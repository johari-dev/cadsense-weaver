import {
  CAD_WS_METHODS,
  CadMilestoneId,
  CadRequestError,
  OnshapeElementId,
  OnshapeFeatureId,
  MessageId,
} from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import {
  batchOf,
  CHANGES,
  draftOf,
  feature,
  milestoneOf,
  MOVED,
  rebuiltHere,
} from "../../../test/fakeCad";
import { answerRpc, threadWithHistory } from "../../../test/fakeEnvironment";
import { drawAround } from "../../../test/drawAround";
import { act } from "../../../test/render";
import { applyOperations } from "../edit/cadFeatures";
import { type CadModelSlotProps, cadPanelSlots } from "./slots";
import {
  SLOW,
  thread,
  stuckThread,
  openPanel,
  button,
  row,
  main,
  now,
  branch,
  label,
  expectPicture,
  expectNoPicture,
  closePreview,
  draft,
  rebuilt,
  ready,
  untrusted,
  merge,
  isSeen,
} from "../../../test/cadShapeTest";

// With milestones, these guard against: one seems lost, or cannot be reached among many; going back loses what came later,
// happens unasked, or is offered where it would undo Onshape's changes; a refusal goes unexplained.

/**
 * The draft with all three changes, of which the milestones have only the first. Its revision is no
 * other test's, because the app never reads the same one twice.
 */
const later = {
  ...draftOf(CHANGES, 30),
  workingFeatures: applyOperations(draft.baseFeatures, CHANGES),
};
const gears = page.getByRole("button", { name: /^Gears, a milestone/ });
const comparison = page.getByRole("region", { name: "Gears compared with now" });

it.each([
  ["narrow", 380, "dark"],
  ["wide", 760, "light"],
] as const)(
  "compares a milestone with now and goes back to it, %s, %i px, %s",
  async (size, width, theme) => {
    const milestones = [milestoneOf("Shafts", 1), milestoneOf("Gears", 2)];
    await using app = await openPanel(
      { draft: later, milestones, ...rebuilt(rebuiltHere(30)) },
      { width, theme },
    );
    await gears.click();
    const changes = comparison.getByRole("list", { name: "Changes" });
    await expect.element(changes).toMatchTextContent(/Bearing bore.*Hole 4/);
    await expect.element(changes).not.toMatchTextContent(/Plate/);
    await expect.element(comparison).toMatchTextContent(/they stay saved as a milestone/);
    // The model is still the draft's, and nothing may suggest otherwise.
    await expect.element(comparison).toMatchTextContent(/Building its shape\. Until then/);
    await expect.element(gears).toHaveAttribute("aria-expanded", "true");
    await expect.element(gears).toHaveAttribute("aria-pressed", "false");
    await expect.element(label, SLOW).toMatchTextContent(/^Local only/);
    await expect.element(now).toHaveAttribute("aria-pressed", "true");
    await expectPicture(now, "local");
    await closePreview(now);
    await app.panel.screenshot({
      path: `__screenshots__/cad-panel/milestone-compare-${size}-${theme}.png`,
    });

    comparison.getByRole("button", { name: "Continue from Gears" }).element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(comparison).not.toBeInTheDocument();
    // The button that had the focus is gone, and the keyboard goes on in the row.
    await vi.waitFor(() => expect(row.element().contains(document.activeElement)).toBe(true));
    // What came later is still there, and the way back to it as well.
    const kept = page.getByRole("button", { name: "Before going back, a milestone" });
    await expect.element(kept).toBeInViewport({ ratio: 1 });
    await expect.element(button("1 change")).toBeVisible();
    await kept.click();
    await expect
      .element(page.getByRole("region", { name: "Before going back compared with now" }))
      .toMatchTextContent(/Hole 4 *Deleted/);
    expect(app.cad.calls).toEqual([]);
  },
);

it("S1 to S4 names the shape above the model only where the row does not, and warns in any case", async () => {
  await using app = await openPanel({ draft: later, ...rebuilt(rebuiltHere(30)) });
  await expect.poll(app.model, SLOW).toBe("local");
  const source = page.getByRole("img", { name: "Local only", exact: true });
  await expect.element(source).toBeInTheDocument();
  expect(isSeen(source)).toBe(false);
  await expect.element(now).toHaveAccessibleName("Now, from this computer");
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/said-once.png" });
  await button("Hide shapes").click();
  await vi.waitFor(() => expect(isSeen(source)).toBe(true));
  await button("Show shapes").click();
  await vi.waitFor(() => expect(isSeen(source)).toBe(false));
  // An incomplete rebuild must still warn above the model even with Now visible.
  await act(() =>
    app.cad.set({ draft: { ...later, revision: 31 }, ...rebuilt(rebuiltHere(31, "bolts")) }),
  );
  const warning = page.getByText("3 features not shown");
  await expect.element(warning).toBeVisible();
  expect(isSeen(warning)).toBe(true);
  expect(isSeen(source)).toBe(false);
});

it("S11 keeps the model where it is when the shape's name has a line of its own", async () => {
  const touch = (enabled: boolean) =>
    cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  await touch(true);
  onTestFinished(async () => {
    await touch(false);
  });
  await using app = await openPanel(
    { draft: { ...later, revision: 32 }, ...rebuilt(rebuiltHere(32)) },
    { width: 380 },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const source = page.getByRole("img", { name: "Local only", exact: true });
  await vi.waitFor(() => expect(isSeen(source)).toBe(true));
  const top = () =>
    app.panel.element().querySelector("[data-cad-frame]")!.getBoundingClientRect().top;
  const before = top();
  await button("Hide shapes").click();
  await expect.element(button("Show shapes")).toBeVisible();
  expect(top()).toBe(before);
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/said-once-touch.png" });
});

const middle = (element: Element) => {
  const { top, height } = element.getBoundingClientRect();
  return top + height / 2;
};
/** How far the icon of a button beside the shapes is from being level with `word`. */
const offLevel = (name: string, word: Element) =>
  Math.abs(middle(button(name).element().querySelector("svg")!) - middle(word));

it("L1 L2 has its icons level with its words, also as a card", async () => {
  await using _app = await openPanel({ draft: later, ...rebuilt(rebuiltHere(30)) });
  await expect.element(now).toBeVisible();
  const isLevel = () => {
    for (const name of ["Save milestone", "Hide shapes"])
      expect(offLevel(name, now.element())).toBeLessThan(1);
  };
  isLevel();
  await button("Save milestone").click();
  await expect.element(page.getByRole("textbox", { name: "Milestone name" })).toBeVisible();
  isLevel();
});

it("L5 keeps the folded warning above the arrow", async () => {
  await using _app = await openPanel({ draft, ...rebuilt(rebuiltHere(3, "bolts")) });
  await button("Hide shapes").click();
  const warning = page.getByText("3 features cannot be shown here");
  await expect.element(warning).toBeVisible();
  expect(warning.element().getBoundingClientRect().bottom).toBeLessThan(
    button("Show shapes").element().getBoundingClientRect().top,
  );
});

it("saves the draft on screen as a milestone, once", async () => {
  await using app = await openPanel({ draft: later, ...rebuilt(rebuiltHere(30)) });
  const save = button("Save milestone");
  await save.click();
  const name = page.getByRole("textbox", { name: "Milestone name" });
  await expect.element(name).toHaveFocus();
  await userEvent.keyboard("Motor");
  // An agent's edit, which the user has not looked at, must not go into it unnoticed.
  await act(() => app.cad.set({ draft: { ...later, revision: 31 }, ...rebuilt(rebuiltHere(31)) }));
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("alert")).toMatchTextContent(/changed a moment ago/);
  await expect.element(row.getByRole("button", { name: /a milestone$/ })).not.toBeInTheDocument();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/milestone-save-refused.png" });
  await button("Save").click();
  await expect.element(row.getByRole("button", { name: "Motor, a milestone" })).toBeVisible();
  await vi.waitFor(() => expect(row.element().contains(document.activeElement)).toBe(true));
  await expect.element(name).not.toBeInTheDocument();
  // There is nothing new to save until the next change.
  await expect.element(save).not.toBeInTheDocument();
  await act(() => app.cad.set({ draft: { ...later, revision: 32 } }));
  await expect.element(save).toBeVisible();

  // A form that went away with the changes stays away, or it would catch what is typed elsewhere.
  await save.click();
  await expect.element(name).toBeVisible();
  await act(() => app.cad.set({ draft: draftOf([], 33) }));
  await expect.element(name).not.toBeInTheDocument();
  await act(() => app.cad.set({ draft: { ...later, revision: 34 } }));
  await expect.element(save).toBeVisible();
  await expect.element(name).not.toBeInTheDocument();
});

it("saves no edit the user was not told about, in whatever order the news comes", async () => {
  await using app = await openPanel({ draft: later, ...rebuilt(rebuiltHere(30)) });
  const alert = page.getByRole("alert");
  const saved = (name: string) => row.getByRole("button", { name: `${name}, a milestone` });
  const edit = (revision: number) =>
    act(() => app.cad.set({ draft: { ...later, revision }, ...rebuilt(rebuiltHere(revision)) }));
  // The refusal comes first and the news of the edit after it. One more press is enough.
  await button("Save milestone").click();
  await userEvent.keyboard("Motor");
  app.cad.refuseSaves(true);
  await button("Save").click();
  await expect.element(alert).toMatchTextContent(/changed a moment ago/);
  app.cad.refuseSaves(false);
  await edit(31);
  await button("Save").click();
  await expect.element(saved("Motor")).toBeVisible();

  // Another failure says nothing about an edit, so the one after it is still refused.
  await edit(32);
  await button("Save milestone").click();
  await userEvent.keyboard("Shafts");
  {
    using _full = answerRpc(CAD_WS_METHODS.saveMilestone, () =>
      Effect.fail(new CadRequestError({ reason: "storage-failed" })),
    );
    await button("Save").click();
    await expect.element(alert).toMatchTextContent(/could not read or save/);
  }
  await edit(33);
  await button("Save").click();
  await expect.element(alert).toMatchTextContent(/changed a moment ago/);
  await expect.element(saved("Shafts")).not.toBeInTheDocument();
  await button("Save").click();
  await expect.element(saved("Shafts")).toBeVisible();
});

it("offers the way back only where it undoes nothing of Onshape's", async () => {
  const old = milestoneOf("Gears", 2, { canRestore: false });
  const elsewhere = milestoneOf("Other part", 1, {
    source: { ...old.source!, elementId: OnshapeElementId.make("9".repeat(24)) },
    canRestore: false,
  });
  const beforeOnshape = milestoneOf("First sketch", 0, { source: null, canRestore: false });
  await using app = await openPanel({
    draft: later,
    milestones: [beforeOnshape, elsewhere, old],
    ...rebuilt(rebuiltHere(30)),
  });
  const goBack = comparison.getByRole("button", { name: "Continue from Gears" });
  await gears.click();
  await expect.element(row.getByText("Other part")).not.toBeInTheDocument();
  // From before the part was in Onshape. It must not seem lost after the first send.
  await expect
    .element(row.getByRole("button", { name: "First sketch, a milestone" }))
    .toBeInTheDocument();
  await expect.element(comparison).toMatchTextContent(/changed in Onshape since this milestone/);
  await expect.element(goBack).not.toBeInTheDocument();

  // While changes are on their way to Onshape, the draft must stay what was sent.
  await act(() =>
    app.cad.set({
      milestones: [milestoneOf("Gears", 2)],
      batch: batchOf({ _tag: "applying", appliedOperations: 1 }),
    }),
  );
  await expect.element(goBack).toBeDisabled();
  await expect.element(comparison).toMatchTextContent(/while your changes are on their way/);
  // Merged, and the draft is from before that. Nothing is on its way any more.
  await act(() => app.cad.set({ batch: batchOf({ _tag: "merged", ...merge }) }));
  await expect.element(comparison).toMatchTextContent(/Sync it first/);
  await expect.element(goBack).toBeDisabled();
  // Also right after the click on Merge, when the batch does not say so yet.
  await act(() => app.cad.set({ batch: ready }));
  await expect.element(goBack).toBeEnabled();
  {
    using _unanswered = answerRpc(CAD_WS_METHODS.merge, () => Effect.never);
    await button("Merge 3 changes").click();
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    await expect.element(goBack).toBeDisabled();
  }
  await act(() => app.goTo(stuckThread));
  await act(() => app.goTo(thread));
  await act(() => app.cad.set({ batch: null }));
  await gears.click();
  app.cad.refuseSaves(true);
  await goBack.click();
  await expect.element(comparison.getByRole("alert")).toMatchTextContent(/changed a moment ago/);
  await expect.element(goBack).toHaveFocus();
  await expect.element(button("3 changes")).toBeVisible();
});

it("keeps a hundred milestones in reach of the mouse and the keyboard", async () => {
  const milestones = Array.from({ length: 100 }, (_, index) =>
    milestoneOf(index === 99 ? "Gears" : `Step ${index}`, index + 1, {
      milestoneId: CadMilestoneId.make(`step-${index}`),
    }),
  );
  await using app = await openPanel(
    { draft: { ...later, revision: 200 }, milestones, ...rebuilt(rebuiltHere(200)) },
    { width: 380 },
  );
  // The newest come first into view. An unopened milestone needs no model or preview.
  expect(row.element().querySelector("canvas")).toBeNull();
  await expect.element(now).toBeInViewport({ ratio: 1 });
  const builds = app.cad.milestonesBuilding.length;
  await expectNoPicture(gears);
  expect(app.cad.milestonesBuilding).toHaveLength(builds);
  await expect.element(now).toBeInViewport({ ratio: 1 });
  expect(app.panel.element().scrollWidth).toBeLessThanOrEqual(app.panel.element().clientWidth);
  await now.click();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(gears).toHaveFocus();
  await expect.element(gears).toBeInViewport({ ratio: 1 });
  await userEvent.keyboard("{Enter}");
  await expect.element(comparison).toBeVisible();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/milestone-many.png" });
  expect(row.element().querySelectorAll("button[tabindex='0']")).toHaveLength(1);
  // Opening a distant milestone must leave it in reach until its model arrives.
  const first = row.getByRole("button", { name: "Step 0, a milestone" });
  await first.click();
  await expect.element(first).toHaveAttribute("aria-expanded", "true");
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  await expect.element(first).toBeInViewport({ ratio: 1 });
  await userEvent.keyboard("{ArrowRight}");
  const next = row.getByRole("button", { name: "Step 1, a milestone" });
  await expect.element(next).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(next).toHaveAttribute("aria-expanded", "true");
  await expect.element(next).toBeInViewport({ ratio: 1 });
  // Scrolling back to Now while Step 1 builds does not ask for a jump when it finishes.
  row.element().scrollLeft = row.element().scrollWidth;
  await expect.element(now).toBeInViewport({ ratio: 1 });
  await act(() => app.cad.set({ milestoneShapes: { "step-1": shapeOf(2) } }));
  await expect.element(next, SLOW).toHaveAttribute("aria-pressed", "true");
  await expect.element(now).toBeInViewport({ ratio: 1 });
  // Main stays selected as the strip grows. A long name fits and remains available in full.
  await main.click();
  const long = "Gearbox mounting holes before the second reduction";
  await act(() => app.cad.set({ milestones: [...milestones, milestoneOf(long, 101)] }));
  await expect.element(main).toBeInViewport({ ratio: 1 });
  const added = row.getByRole("button", { name: long + ", a milestone" });
  await added.hover();
  await expect.element(page.getByText(long + ", a milestone")).toBeVisible();
  await added.click();
  await act(() => app.cad.set({ milestoneShapes: { "milestone-101": shapeOf(101) } }));
  await expect.element(added, SLOW).toHaveAttribute("aria-pressed", "true");
  await button("Hide shapes").click();
  await button("Show shapes").click();
  await expect.element(added).toBeInViewport({ ratio: 1 });
  await expect.element(added).toHaveAttribute("aria-pressed", "true");
  // Crossing to the sheet remounts the whole panel. Select the long name there, then shrink it.
  await page.viewport(440, 700);
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  await expect.element(now).toBeInViewport({ ratio: 1 });
  await added.click();
  await expect.element(added, SLOW).toHaveAttribute("aria-pressed", "true");
  for (const width of [430, 390, 360, 330]) {
    await page.viewport(width, 700);
    await expect.element(added).toHaveAttribute("aria-pressed", "true");
    await expect.element(added).toBeInViewport({ ratio: 1 });
  }
});

it("leaves room for the model and the buttons, however much has changed", async () => {
  const added = Array.from({ length: 40 }, (_, index) => ({
    ...later.workingFeatures[1]!,
    featureId: OnshapeFeatureId.make(`added-${index}`),
    name: `Added ${index}`,
  }));
  await using app = await openPanel({
    draft: { ...later, workingFeatures: [...later.workingFeatures, ...added] },
    milestones: [milestoneOf("Gears", 2)],
    ...rebuilt(rebuiltHere(30)),
  });
  await expect.poll(app.model, SLOW).toBe("local");
  await gears.click();
  const goBack = comparison.getByRole("button", { name: "Continue from Gears" });
  for (const height of [700, 420]) {
    await page.viewport(1500, height);
    await expect.element(goBack).toBeInViewport({ ratio: 1 });
    const whole = app.panel.element().getBoundingClientRect();
    // From the panel's top to the first line of the row is the model's.
    const share = (row.element().getBoundingClientRect().top - whole.top) / whole.height;
    expect(share).toBeGreaterThan(0.38);
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/milestone-long-${height}.png` });
  }
});

/** What this computer made of a milestone. */
const shapeOf = (revision: number, stopsAt: string | null = null) => rebuiltHere(revision, stopsAt);
const toolbar = page.getByRole("toolbar", { name: "Model tools" });

// With a milestone's own shape, these guard against: it passes for the draft's or Onshape's, or for
// another milestone; nothing says that it takes minutes or never comes; it cannot be left, or goes on
// being built for nobody; an edit takes it away; Send seems to include it.
it.each([
  ["narrow", 380, "dark"],
  ["wide", 760, "light"],
] as const)(
  "shows a milestone's own shape once it is built, %s, %i px, %s",
  async (size, width, theme) => {
    const milestones = [milestoneOf("Shafts", 1), milestoneOf("Gears", 2)];
    await using app = await openPanel(
      { draft: later, milestones, ...rebuilt(rebuiltHere(30)) },
      { width, theme },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    await gears.click();
    // It can take minutes. Until then the draft stays on screen and is called that.
    await expect.element(comparison).toMatchTextContent(/Building its shape/);
    await expect.element(now).toHaveAttribute("aria-pressed", "true");
    await expect.element(label).toMatchTextContent(/^Local only/);

    await act(() => app.cad.set({ milestoneShapes: { "milestone-2": shapeOf(2, "bolts") } }));
    await expect.poll(app.model, SLOW).toBe("milestone");
    await expect.element(page.getByText(/^Loading the model/), SLOW).not.toBeInTheDocument();
    const shown = page.getByRole("status").filter({ hasText: /^Gears · Local only/ });
    await expect.element(shown).toHaveTextContent("Gears · Local only3 features not shown");
    await expect
      .element(comparison)
      .toMatchTextContent(/Weaver cannot build “Bolt holes” on this computer yet/);
    await expect.element(gears).toHaveAttribute("aria-pressed", "true");
    await expect.element(now).toHaveAttribute("aria-pressed", "false");
    // Looking is all there is to do on it: no editing, and no Send that seems to include it.
    await expect.element(toolbar.getByRole("button", { name: "Measure" })).toBeEnabled();
    await expect.element(button("Add hole")).not.toBeInTheDocument();
    await expect.element(button(/^Send to Onshape/)).not.toBeInTheDocument();
    await expectPicture(gears, "milestone");
    await closePreview(gears);
    await app.panel.screenshot({
      path: `__screenshots__/cad-panel/milestone-shape-${size}-${theme}.png`,
    });

    // An agent goes on working, which changes the draft and not the milestone.
    await act(() =>
      app.cad.set({ draft: { ...later, revision: 31 }, ...rebuilt(rebuiltHere(31)) }),
    );
    await expect.element(gears).toHaveAttribute("aria-pressed", "true");
    expect(app.model()).toBe("milestone");

    // Back and forth compares the two, with the comparison still open.
    await now.click();
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(comparison).toMatchTextContent(/The model shows another shape/);
    await expect.element(button(/^Send to Onshape/)).toBeVisible();
    await gears.click();
    await expect.poll(app.model, SLOW).toBe("milestone");
    await comparison.getByRole("button", { name: "Close" }).click();
    await expect.element(comparison).not.toBeInTheDocument();
    await expect.element(now).toHaveAttribute("aria-pressed", "true");
    // The picture stays, although the server has no such shape any more.
    await expectPicture(gears, "milestone");
    // And it goes on saying that this is not all of it.
    await expect.element(gears).toHaveAccessibleName("Gears, a milestone, incomplete");
    expect(app.cad.calls).toEqual([]);
  },
);

// Holding a button to see the other one of the two. The failures (H1 to H9) are in the lane's list.
const hold = comparison.getByRole("button", { name: /^Hold to see/ });
const press = (key: string, target: EventTarget = document.body, fields: KeyboardEventInit = {}) =>
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...fields }),
    );
  });
const letGo = (key: string, target: EventTarget = document.body) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
  });
const compared = {
  draft: later,
  milestones: [milestoneOf("Shafts", 1), milestoneOf("Gears", 2)],
  milestoneShapes: { "milestone-2": shapeOf(2) },
  ...rebuilt(rebuiltHere(30)),
};

it.each([
  ["narrow", 380, "dark"],
  ["wide", 760, "light"],
] as const)(
  "H1 H3 H6 H8 shows the other one for as long as a button is held, %s, %i px, %s",
  async (size, width, theme) => {
    await using app = await openPanel(compared, { width, theme });
    await expect.poll(app.model, SLOW).toBe("local");
    await gears.click();
    await expect.poll(app.model, SLOW).toBe("milestone");
    await expect.element(hold).toMatchTextContent(/^Hold to see now/);
    const at = () => JSON.stringify(hold.element().getBoundingClientRect());
    const place = at();
    const shoot = (name: string) =>
      app.panel.screenshot({ path: `__screenshots__/cad-panel/hold-${name}-${size}-${theme}.png` });
    await shoot("before");

    await hold.hover();
    const pointer = (type: string) =>
      act(() => {
        const event = new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1 });
        hold.element().dispatchEvent(event);
      });
    await pointer("pointerdown");
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(label).toMatchTextContent(/^Local only/);
    await expect.element(hold).toMatchTextContent(/^Hold to see now/);
    await expect.element(hold).toHaveAttribute("aria-pressed", "true");
    // In the row, the choice stays what it was.
    await expect.element(gears).toHaveAttribute("aria-pressed", "true");
    await expect.element(now).toHaveAttribute("aria-pressed", "false");
    // Only to look at, or the tools would come and go with the finger.
    await expect.element(button("Add hole")).not.toBeInTheDocument();
    await expect.element(button(/^Send to Onshape/)).not.toBeInTheDocument();
    await expect.element(toolbar.getByRole("button", { name: "Measure" })).toBeEnabled();
    expect(at()).toBe(place);
    await shoot("now");
    await pointer("pointerup");
    await expect.poll(app.model, SLOW).toBe("milestone");

    // From the draft it is the other way around.
    await now.click();
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(hold).toMatchTextContent(/^Hold to see before/);
    await press("b");
    await expect.poll(app.model, SLOW).toBe("milestone");
    await expect
      .element(page.getByRole("status").filter({ hasText: /^Gears · Local only/ }))
      .toBeVisible();
    await expect.element(gears).toHaveAttribute("aria-pressed", "false");
    await expect.element(now).toHaveAttribute("aria-pressed", "true");
    await letGo("b");
    await expect.poll(app.model, SLOW).toBe("local");
    // Whoever cannot hold a pointer down has the keys on the button itself.
    (hold.element() as HTMLElement).focus();
    await press(" ", hold.element());
    await expect.poll(app.model, SLOW).toBe("milestone");
    await letGo(" ", hold.element());
    await expect.poll(app.model, SLOW).toBe("local");
    // The shapes were there all the time.
    expect(app.cad.milestonesBuilding).toEqual(["milestone-2"]);
  },
);

it.each([
  [360, "complete"],
  [540, "complete"],
  [360, "behind and incomplete"],
  [360, "ready to merge"],
] as const)(
  "keeps a long milestone aligned while holding B, %i px, %s draft",
  async (width, state) => {
    const sending = state === "ready to merge";
    const name = "Gears with the longer shafts and the small clearance behind the bearing plate";
    await using app = await openPanel(
      {
        ...compared,
        milestones: [milestoneOf(name, 2)],
        batch: sending ? ready : null,
        ...rebuilt(state === "behind and incomplete" ? rebuiltHere(29, "bolts") : rebuiltHere(30)),
      },
      { width },
    );
    await expect.poll(app.model, SLOW).toBe(sending ? "batch" : "local");
    // The branch is drawn before its checks finish. Let Merge become focusable before leaving it.
    if (sending) await expect.element(button("Merge 3 changes"), SLOW).toBeEnabled();
    await button(/^Gears with the longer shafts/).click();
    await expect.poll(app.model, SLOW).toBe("milestone");
    await now.click();
    await expect.poll(app.model, SLOW).toBe("local");
    const liveRect = async () => {
      await expect.element(page.getByText(/^Loading the model/), SLOW).not.toBeInTheDocument();
      const canvas = app.panel
        .element()
        .querySelector<HTMLCanvasElement>("canvas:not([aria-hidden])")!;
      await expect.element(canvas).toBeVisible();
      const { top, left, width, height } = canvas.getBoundingClientRect();
      return { top, left, width, height };
    };
    const draftRect = await liveRect();
    if (state === "behind and incomplete") {
      // The row identifies the older draft. The canvas reports its omissions
      // without also warning about the new revision while it is being drawn.
      await expect.element(now).toHaveAccessibleName(/Without your latest changes/);
      await expect.element(label).toHaveTextContent("Local only3 features not shown");
      await app.panel.screenshot({ path: "__screenshots__/cad-panel/hold-behind.png" });
    }
    const controls = [button("6 features"), label];
    if (sending) {
      await expect.element(button(/^Send to Onshape/)).not.toBeInTheDocument();
      await app.panel.screenshot({ path: "__screenshots__/cad-panel/hold-sent.png" });
      button("Merge 3 changes").element().focus();
      await expect.element(button("Merge 3 changes")).toHaveFocus();
    } else {
      controls.push(button("3 changes"), button(/^Send to Onshape/));
    }
    for (const control of controls) {
      await expect.element(control).toBeInViewport({ ratio: 1 });
      expect(control.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(draftRect.top);
    }
    await press("b");
    await expect.poll(app.model, SLOW).toBe("milestone");
    await expect
      .element(page.getByRole("status").filter({ hasText: name }))
      .toMatchTextContent(/ · Local only/);
    expect(await liveRect()).toEqual(draftRect);
    if (sending) await expect.element(button("Merge 3 changes")).not.toBeInTheDocument();
    await app.panel.screenshot({
      path: `__screenshots__/cad-panel/hold-long-${width}-${state}.png`,
    });
    await letGo("b");
    await expect.poll(app.model, SLOW).toBe("local");
    if (sending) {
      await expect.element(button("Merge 3 changes")).toBeVisible();
      await expect.element(button("Merge 3 changes")).toHaveFocus();
    }
    expect(await liveRect()).toEqual(draftRect);
  },
);

it.each(["running", "waiting"] as const)(
  "keeps a %s send in reach while holding B",
  async (state) => {
    const batch =
      state === "running"
        ? { ...ready, agreed: {} }
        : { ...ready, asks: { reason: "assembly", names: [] } as const };
    await using app = await openPanel({ ...compared, batch }, { width: 360 });
    const control =
      state === "running"
        ? button("Stop")
        : page.getByText("This waits for you because an assembly may lose a part.");
    const next = button("Send to Onshape and merge");
    await expect.element(control).toBeVisible();
    if (state === "running") await expect.element(next).toBeEnabled();
    await gears.click();
    await expect.poll(app.model, SLOW).toBe("milestone");
    expect.soft(next.query()).toBeNull();
    await now.click();
    await expect.poll(app.model, SLOW).toBe("local");
    if (state === "running") await expect.element(next).toBeEnabled();
    await press("b");
    try {
      await expect.poll(app.model, SLOW).toBe("milestone");
      await expect.element(control).toBeVisible();
      expect.soft(next.query()).toBeNull();
    } finally {
      await letGo("b");
    }
    if (state === "running") await expect.element(next).toBeEnabled();
  },
);

it("H1 a real press is held wherever the mouse goes, and ends where it is let go", async () => {
  await using app = await openPanel(compared);
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
    cdp().send("Input.dispatchMouseEvent", {
      type,
      x: frame.left + x,
      y: frame.top + y,
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      clickCount: 1,
    });
  const { x, y } = hold.element().getBoundingClientRect();
  await mouse("mousePressed", x + 20, y + 10);
  await expect.poll(app.model, SLOW).toBe("local");
  await mouse("mouseMoved", 200, 100);
  await mouse("mouseMoved", 10, 10);
  await expect.element(hold).toHaveAttribute("aria-pressed", "true");
  expect(app.model()).toBe("local");
  await mouse("mouseReleased", 10, 10);
  await expect.poll(app.model, SLOW).toBe("milestone");
  await expect.element(hold).toHaveAttribute("aria-pressed", "false");
});

it("V14 tells the model that it is only held, so that the view stays, and no longer than that", async () => {
  const { Model } = cadPanelSlots;
  const isHeld = new Map<string, boolean | undefined>();
  using _slot = {
    [Symbol.dispose]: () => void Object.assign(cadPanelSlots, { Model }),
  };
  Object.assign(cadPanelSlots, {
    Model: (props: CadModelSlotProps) => {
      isHeld.set(props.source._tag, props.isHeld);
      return <Model {...props} />;
    },
  });
  await using app = await openPanel(compared);
  await expect.poll(app.model, SLOW).toBe("local");
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  expect(isHeld.get("milestone")).toBe(false);
  await press("b");
  await expect.poll(app.model, SLOW).toBe("local");
  expect(isHeld.get("local")).toBe(true);
  await letGo("b");
  await expect.poll(app.model, SLOW).toBe("milestone");
  expect(isHeld.get("milestone")).toBe(false);
});

it("V23 shows a shape for good when it is chosen while it is held", async () => {
  await using app = await openPanel(compared);
  await expect.poll(app.model, SLOW).toBe("local");
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  await press("b");
  await expect.poll(app.model, SLOW).toBe("local");
  await now.click();
  const { length } = app.asked;
  await letGo("b");
  // The same shape as before, but now it is the one that a later one is compared with.
  await expect.poll(() => app.asked.slice(length).map(({ _tag }) => _tag)).toEqual(["local"]);
  await expect.poll(app.model, SLOW).toBe("local");
});

it("H1 H2 B lets go with the window, and is a letter wherever somebody types", async () => {
  await using app = await openPanel(compared);
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  await press("B");
  await expect.poll(app.model, SLOW).toBe("local");
  await act(() => void window.dispatchEvent(new Event("blur")));
  await expect.poll(app.model, SLOW).toBe("milestone");

  const isHeld = () => hold.element().getAttribute("aria-pressed");
  await press("b", page.getByTestId("composer-editor").element());
  expect(isHeld()).toBe("false");
  for (const field of ["ctrlKey", "metaKey", "altKey", "shiftKey"]) {
    await press("b", document.body, { [field]: true });
    expect(isHeld()).toBe("false");
  }
  await button("Views").click();
  await expect.element(page.getByRole("menu")).toBeVisible();
  await press("b", page.getByRole("menu").element());
  expect(isHeld()).toBe("false");
  await userEvent.keyboard("{Escape}");

  // Closed while it is held, nothing of it is left for the next one.
  await press("b");
  await expect.poll(app.model, SLOW).toBe("local");
  await comparison.getByRole("button", { name: "Close" }).click();
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  // The key is still down, and goes on repeating.
  await press("b", document.body, { repeat: true });
  await expect.element(hold).toHaveAttribute("aria-pressed", "false");
});

it("H1 H8 the last one that lets go ends it, and a new branch does not turn it around", async () => {
  await using app = await openPanel(compared);
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  const pointer = (type: string, pointerId: number) =>
    act(() => {
      hold.element().dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId }));
    });
  await hold.hover();
  await pointer("pointerdown", 1);
  await press("b");
  await letGo("b");
  await press(" ", hold.element());
  await press("Enter", hold.element());
  await letGo("Enter", hold.element());
  await pointer("pointerup", 1);
  await expect.element(hold).toHaveAttribute("aria-pressed", "true");
  await pointer("pointerdown", 1);
  await letGo(" ", hold.element());
  await expect.element(hold).toHaveAttribute("aria-pressed", "true");
  await expect.poll(app.model, SLOW).toBe("local");
  await act(() => app.cad.set({ batch: ready }));
  await expect.element(branch).toHaveAttribute("aria-pressed", "true");
  await expect.element(hold).toMatchTextContent(/^Hold to see now/);
  expect(app.model()).toBe("local");
  await pointer("pointerup", 1);
  await expect.element(hold).toMatchTextContent(/^Hold to see before/);
  await expect.poll(app.model, SLOW).toBe("batch");
});

it("H2 B stays with whatever the user has given it to", async () => {
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "b", command: "commandPalette.toggle" },
  ]);
  await using app = await openPanel(compared, { keybindings });
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  await press("b");
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  // It was never let go here, so it would still be held.
  await expect.element(hold).toHaveAttribute("aria-pressed", "false");
  expect(app.model()).toBe("milestone");
});

it("H4 there is no button without two shapes to show", async () => {
  await using app = await openPanel({ ...compared, milestoneShapes: {} });
  await gears.click();
  await expect.element(comparison).toMatchTextContent(/Building its shape/);
  await expect.element(hold).not.toBeInTheDocument();
  await press("b");
  expect(app.model()).toBe("local");
  await act(() => app.cad.set({ milestoneShapes: { "milestone-2": shapeOf(2) } }));
  await expect.element(hold).toBeVisible();
  await expect.poll(app.model, SLOW).toBe("milestone");
  // The draft itself cannot be built here.
  await press("b");
  await expect.poll(app.model, SLOW).toBe("local");
  await act(() => app.cad.set(rebuilt({ ...rebuiltHere(30), modelId: null })));
  await expect.element(hold).not.toBeInTheDocument();
  await expect.poll(app.model, SLOW).toBe("milestone");
  // Nor has Onshape a shape of a part that is still empty there.
  await act(() =>
    app.cad.set({ draft: { ...draftOf([], 31), baseFeatures: [], workingFeatures: [] } }),
  );
  await expect.element(comparison).toBeVisible();
  await expect.element(hold).not.toBeInTheDocument();
});

it("H4 H6 a shape that is gone comes back or takes the button along, each time", async () => {
  await using app = await openPanel(compared);
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  for (const count of [2, 3]) {
    // Another window had the server build another one, and this one's shape is gone.
    app.cad.milestonesBuilding.push("milestone-1");
    await press("b");
    await vi.waitFor(() =>
      expect(app.cad.milestonesBuilding.filter((one) => one === "milestone-2")).toHaveLength(count),
    );
    // That can take minutes, so it does not come up by itself although the key is still down.
    await expect.element(hold).toHaveAttribute("aria-pressed", "false");
    await expect.poll(app.model, SLOW).toBe("local");
    await letGo("b");
  }

  // A newer rebuild has replaced the draft's shape, which says nothing about Onshape's.
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  app.replaced.add(rebuiltHere(30).modelId!);
  await press("b");
  await expect.element(page.getByText(/no model to show/)).toBeVisible();
  await letGo("b");
  await act(() => app.cad.set({ draft: draftOf([], 31) }));
  await expect.element(hold).toBeVisible();

  // Onshape has features of the part and nothing to draw.
  app.synced.isThere = false;
  await press("b");
  await expect.element(hold).not.toBeInTheDocument();
  await expect.poll(app.model, SLOW).toBe("milestone");
});

it("says which values an older version is drawn with, also when they cannot be changed here", async () => {
  await using app = await openPanel(compared);
  await gears.click();
  await expect.element(comparison).toMatchTextContent(/Its shape is built/);
  const sentence = comparison.getByText(/Values from Variable Studios are the current ones/);
  await expect.element(sentence).not.toBeInTheDocument();
  // One inside another. Weaver reads what it holds and does not offer it for a change.
  const table = { variableStudioReference: { entityType: "nested" }, variables: [] };
  const synced = { ...later, revision: 31, variableTables: [table], variableStudios: [] };
  await act(() => app.cad.set({ draft: synced, ...rebuilt(rebuiltHere(31)) }));
  await expect.element(sentence).toBeVisible();
});

it.each([380, 760])("keeps a cut from the draft to a milestone, %i px", async (width) => {
  const milestones = [milestoneOf("Shafts", 1), milestoneOf("Gears", 2)];
  await using app = await openPanel(
    { draft: later, milestones, ...rebuilt(rebuiltHere(30)) },
    { width, theme: "light" },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const section = toolbar.getByRole("button", { name: "Section" });
  const bar = page.getByRole("group", { name: "Section" });
  await section.click();
  await page.getByRole("slider", { name: "Position of the cut" }).element().focus();
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(bar).toMatchTextContent(/Cut 0\.05 in/);
  await gears.click();
  await act(() => app.cad.set({ milestoneShapes: { "milestone-2": shapeOf(2) } }));
  await expect.poll(app.model, SLOW).toBe("milestone");
  await expect.element(bar).toMatchTextContent(/Cut 0\.05 in/);
  await expect.element(section).toHaveAttribute("aria-pressed", "true");
  // Clear of the notes, which are as wide as a narrow panel.
  const across = page.getByRole("button", { name: "Cut across X" }).element();
  await vi.waitFor(() => {
    const { x, y, width, height } = across.getBoundingClientRect();
    expect(document.elementFromPoint(x + width / 2, y + height / 2)).toBe(across);
  });
  await app.panel.screenshot({ path: `__screenshots__/cad-panel/milestone-section-${width}.png` });
  // There is no editing layer here, which listens for Escape elsewhere.
  if (width === 380) {
    const measure = toolbar.getByRole("button", { name: "Measure" });
    await measure.click();
    await userEvent.keyboard("{Escape}");
    await expect.element(measure).toHaveAttribute("aria-pressed", "false");
    await expect.element(bar).toBeVisible();
    await userEvent.keyboard("{Escape}");
  } else await section.click();
  await expect.element(bar).not.toBeInTheDocument();
});

it("asks for one milestone at a time, and gives up the one the user leaves", async () => {
  const milestones = [milestoneOf("Shafts", 1), milestoneOf("Gears", 2)];
  await using app = await openPanel({ draft: later, milestones, ...rebuilt(rebuiltHere(30)) });
  const shafts = page.getByRole("button", { name: "Shafts, a milestone" });
  await gears.click();
  await vi.waitFor(() => expect(app.cad.milestonesBuilding).toEqual(["milestone-2"]));
  await shafts.click();
  await vi.waitFor(() => expect(app.cad.milestonesLeft).toEqual(["milestone-2"]));
  await vi.waitFor(() =>
    expect(app.cad.milestonesBuilding).toEqual(["milestone-2", "milestone-1"]),
  );
  // An answer about the one the user left changes nothing.
  await act(() => app.cad.set({ milestoneShapes: { "milestone-2": shapeOf(2) } }));
  await expect.element(shafts).toHaveAttribute("aria-expanded", "true");
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  // Pressed again while there is nothing to see, it closes and ends the rebuild.
  await shafts.click();
  await expect.element(shafts).toHaveAttribute("aria-expanded", "false");
  await vi.waitFor(() => expect(app.cad.milestonesLeft).toEqual(["milestone-2", "milestone-1"]));
  // Each was started once, because each start can cost minutes.
  expect(app.cad.milestonesBuilding).toEqual(["milestone-2", "milestone-1"]);

  // Chosen again it is asked again, because the server has kept the other one's shape since.
  await gears.click();
  await expect.element(gears).toHaveAttribute("aria-pressed", "true");
  await expect.poll(app.model, SLOW).toBe("milestone");
  expect(app.cad.milestonesBuilding).toHaveLength(3);
});

it("shows a milestone from before a sync to look at only, and says so", async () => {
  const older = milestoneOf("Gears", 2, { canRestore: false });
  await using app = await openPanel({
    draft: later,
    milestones: [older],
    milestoneShapes: { "milestone-2": shapeOf(2) },
    ...rebuilt(rebuiltHere(30)),
  });
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  const shown = page.getByRole("img", {
    name: "Gears. From before the last sync, to look at only",
  });
  await expect.element(shown).toBeVisible();
  await expect.element(button(/^Send to Onshape/)).not.toBeInTheDocument();
  await expect.element(button("Add hole")).not.toBeInTheDocument();
  await expect
    .element(comparison.getByRole("button", { name: "Continue from Gears" }))
    .not.toBeInTheDocument();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/milestone-before-sync.png" });
  // Held, it shows the draft as it is, and then the older one again.
  await press("b");
  await expect.poll(app.model, SLOW).toBe("local");
  await letGo("b");
  await expect.poll(app.model, SLOW).toBe("milestone");
});

it("says why there is no shape of a milestone, and still compares it", async () => {
  const older = milestoneOf("Gears", 2, { canRestore: false });
  const first = milestoneOf("First sketch", 1, { source: null, canRestore: false });
  const stop = {
    featureId: null,
    reason: "not-compared",
    message: "Onshape's shape of this older part is gone, so this one cannot be checked.",
  } as const;
  await using app = await openPanel({
    draft: later,
    milestones: [first, older],
    milestoneShapes: {
      "milestone-2": { ...shapeOf(2, "outline"), modelId: null, stop },
      "milestone-1": new CadRequestError({ reason: "storage-failed" }),
    },
    ...rebuilt(rebuiltHere(30)),
  });
  await gears.click();
  await expect
    .element(comparison)
    .toMatchTextContent(
      /The model does not show this milestone\. Onshape's shape of this older part/,
    );
  await expect.element(comparison).toMatchTextContent(/Hole 4 *Added/);
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/milestone-no-shape.png" });
  await page.getByRole("button", { name: "First sketch, a milestone" }).click();
  const second = page.getByRole("region", { name: "First sketch compared with now" });
  await expect.element(second).toMatchTextContent(/could not read or save the local copy/);
  await expect.element(second).toMatchTextContent(/from before the part was in this Part Studio/);
});

it("gives way to a branch the user is waiting for", async () => {
  await using app = await openPanel({
    draft: later,
    milestones: [milestoneOf("Gears", 2)],
    milestoneShapes: { "milestone-2": shapeOf(2) },
    ...rebuilt(rebuiltHere(30)),
  });
  await gears.click();
  await expect.element(gears).toHaveAttribute("aria-pressed", "true");
  await act(() => app.cad.set({ batch: ready }));
  await expect.element(branch).toHaveAttribute("aria-pressed", "true");
  await gears.click();
  await expect.element(gears).toHaveAttribute("aria-pressed", "true");
  // Merging is about the branch, and its card says so beside any shape.
  await expect.element(button("Merge 3 changes")).toBeVisible();
});

it("takes nothing away that is in use when the chat asks for a shape, and has a place for the keyboard", async () => {
  const before = milestoneOf(null, 2, { milestoneId: CadMilestoneId.make("request-0") });
  await using app = await openPanel({
    draft: draftOf([], 40),
    ...rebuilt(rebuiltHere(40)),
    requests: [
      {
        messageId: MessageId.make(`${thread.id}-user-0`),
        before,
        changes: 2,
        isInDraft: true,
        keptIn: null,
      },
    ],
    milestoneShapes: { "request-0": shapeOf(2) },
  });
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Add hole"), SLOW).toBeEnabled();
  await button("Add hole").click();
  await act(() => app.cad.set({ draft: { ...later, revision: 41 }, ...rebuilt(rebuiltHere(41)) }));
  // A name typed for a milestone is of the draft, so the card takes its place.
  await button("Save milestone").click();
  await expect.element(page.getByLabelText("Milestone name")).toBeVisible();
  const line = button("Show before this");
  await line.click();
  const card = page.getByRole("region", { name: /^Before “.*” compared with now/ });
  await expect.element(card).toMatchTextContent(/Press the button under your message again/);
  await expect.element(page.getByLabelText("Milestone name")).not.toBeInTheDocument();
  await expect.element(button("Add hole")).toHaveAttribute("aria-pressed", "true");
  await expect.element(line).toHaveAttribute("aria-pressed", "false");
  await line.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  const shown = button("Showing before this");
  await expect.element(shown).toHaveAttribute("aria-pressed", "true");
  // It has no picture in the row, which is still one stop for the Tab key.
  expect(row.element().querySelectorAll('[tabindex="0"]').length).toBe(1);
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(shown).not.toBeInTheDocument();
  await expect.element(line).toBeVisible();
});

it("takes nothing away that is in use when a milestone's shape arrives", async () => {
  const milestones = [milestoneOf("Shafts", 1), milestoneOf("Gears", 2)];
  await using app = await openPanel({
    draft: draftOf([], 40),
    milestones,
    ...rebuilt(rebuiltHere(40)),
  });
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Add hole"), SLOW).toBeEnabled();
  await button("Add hole").click();
  // The tool holds main, also when an agent edits the draft.
  await act(() => app.cad.set({ draft: { ...later, revision: 41 }, ...rebuilt(rebuiltHere(41)) }));
  await gears.click();
  await expect.element(comparison).toBeVisible();
  await expect.element(main).toHaveAttribute("aria-pressed", "true");
  await expect.element(button("Add hole")).toHaveAttribute("aria-pressed", "true");
  await act(() => app.cad.set({ milestoneShapes: { "milestone-2": shapeOf(2) } }));
  await expect.element(comparison).toMatchTextContent(/Press the milestone to see its own/);
  await expect.element(button("Add hole")).toHaveAttribute("aria-pressed", "true");
  // Now that there is something to see, pressing it is the user's decision.
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");

  // A size typed in the feature list, which goes away with the editing layer.
  await now.click();
  await page.getByRole("button", { name: "Shafts, a milestone" }).click();
  await button(/^\d+ features$/).click();
  await button(/^Plate (?!outline)/).click();
  const depth = page.getByRole("textbox", { name: "Plate Depth" }).first();
  await userEvent.click(depth);
  await userEvent.keyboard("{Control>}a{/Control}0.7");
  await act(() =>
    app.cad.set({ milestoneShapes: { "milestone-1": shapeOf(1), "milestone-2": shapeOf(2) } }),
  );
  await expect
    .element(page.getByRole("region", { name: "Shafts compared with now" }))
    .toMatchTextContent(/Press the milestone to see its own/);
  await expect.element(depth).toHaveValue("0.7");
  // Main and the branch are of one version, and text that was refused stays through both.
  await userEvent.keyboard("{Control>}a{/Control}1,500{Enter}");
  await act(() => app.cad.set({ batch: ready }));
  await expect.element(branch).toHaveAttribute("aria-pressed", "true");
  await main.click();
  await branch.click();
  await gears.click();
  await expect.element(comparison).toMatchTextContent(/Press the milestone to see its own/);
  await expect.element(depth).toHaveValue("1,500");
  await page.getByRole("button", { name: "Shafts, a milestone" }).click();
  await act(() => app.cad.set({ batch: null }));
  await expect.element(depth).toHaveValue("1,500");
  await userEvent.click(depth);
  await userEvent.keyboard("{Escape}");
  // Nothing is in use any more, so the milestone the user asked for last appears by itself.
  await expect
    .element(page.getByRole("button", { name: "Shafts, a milestone" }))
    .toHaveAttribute("aria-pressed", "true");
});

it("has a milestone built again when another window took its place", async () => {
  await using app = await openPanel({
    draft: later,
    milestones: [milestoneOf("Gears", 2)],
    milestoneShapes: { "milestone-2": shapeOf(2) },
    ...rebuilt(rebuiltHere(30)),
  });
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  app.cad.milestonesBuilding.push("milestone-of-another-window");
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  await expect.element(page.getByText("There is no model to show yet.")).not.toBeInTheDocument();
  // As often as it happens.
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  app.cad.milestonesBuilding.push("milestone-of-another-window");
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  const other = "milestone-of-another-window";
  expect(app.cad.milestonesBuilding).toEqual([
    "milestone-2",
    other,
    "milestone-2",
    other,
    "milestone-2",
  ]);
});

it("P1 asks for an open milestone again after a sync at the same version", async () => {
  await using app = await openPanel({
    draft: later,
    milestones: [milestoneOf("Gears", 2)],
    milestoneShapes: { "milestone-2": shapeOf(2, "bolts") },
    ...rebuilt(rebuiltHere(30)),
  });
  const shown = page.getByRole("status").filter({ hasText: /^Gears · Local only/ });
  await gears.click();
  await expect.element(shown, SLOW).toMatchTextContent(/3 features not shown/);
  // The sync brought what was missing, and nothing else tells of it.
  const manifest = { ...later.manifest!, syncedAt: "2026-03-18T08:00:00.000Z" };
  await act(() =>
    app.cad.set({
      draft: { ...later, manifest },
      milestoneShapes: { "milestone-2": shapeOf(2) },
    }),
  );
  await expect.element(shown, SLOW).toHaveTextContent("Gears · Local only");
  await expect
    .element(shown.getByRole("img", { name: "Gears · Local only. Not checked by Onshape" }))
    .toBeVisible();
  await expect.poll(app.model, SLOW).toBe("milestone");
  expect(app.cad.milestonesBuilding).toEqual(["milestone-2", "milestone-2"]);

  // While the draft is on screen, a sync has nothing built that nobody looks at.
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  const again = { ...later.manifest!, syncedAt: "2026-03-18T09:00:00.000Z" };
  await act(() => app.cad.set({ draft: { ...later, manifest: again } }));
  await expect.element(comparison).toMatchTextContent(/The model shows another shape/);
  expect(app.cad.milestonesBuilding).toHaveLength(2);
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  expect(app.cad.milestonesBuilding).toHaveLength(3);
});

it("P2 P3 says what is on screen for as long as it is, and not what comes next", async () => {
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(3, "bolts")) });
  await expect.poll(app.model, SLOW).toBe("local");
  // Only the live model stays while the next one loads. A kept picture goes at once.
  await expect.element(page.getByText(/^Loading the model/), SLOW).not.toBeInTheDocument();
  let answer = () => {};
  app.waiting.for = new Promise((resolve) => (answer = resolve));
  // A sync, after which this computer cannot be trusted with the part any more.
  await act(() => app.cad.set({ draft: { ...draft, revision: 4 }, ...rebuilt(untrusted(4)) }));
  await expect.element(main).toHaveAttribute("aria-pressed", "true");
  await expect.element(app.panel.getByText("Loading the model")).toBeVisible();
  expect(app.model()).toBe("local");
  await expect
    .element(label)
    .toHaveTextContent("Local onlyWithout your latest changes3 features not shown");
  await expect
    .element(page.getByText(/you see the part as it is in Onshape/))
    .not.toBeInTheDocument();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/shapes-next-one-loads.png" });

  answer();
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(label).toHaveTextContent("Onshape Main");
  await expect.element(page.getByText(/you see the part as it is in Onshape/)).toBeVisible();
});

it("keeps the shape and the request about it when the last change is taken back", async () => {
  const before = { ...draft, revision: 61 };
  // A thread of its own, as the app keeps how the user last looked at the part of a thread.
  await using app = await openPanel(
    { draft: before, ...rebuilt(rebuiltHere(61)) },
    { on: threadWithHistory("thread-circled", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(page.getByText(/^Loading the model/), SLOW).not.toBeInTheDocument();
  await button("Circle an area to ask about").click();
  const { x, y, width, height } = app.panel
    .element()
    .querySelector("canvas")!
    .getBoundingClientRect();
  // On the side. The circled face turns blue, and the shape is told by its color on top.
  const side = { x: x + width * 0.28, y: y + height * 0.52 };
  await drawAround(side, { x: side.x + 40, y: side.y + 40 });
  const request = page.getByRole("textbox", { name: "Request" });
  await expect.element(request).toHaveFocus();
  await expect.element(page.getByText("Faces: 1, edges: 0")).toBeVisible();
  await userEvent.keyboard("Too bulky");
  await act(() => app.cad.set({ draft: draftOf([], 62), ...rebuilt(rebuiltHere(62)) }));
  // Time for the panel to go to another shape, if it were to.
  await expect.element(button(/changes?$/)).not.toBeInTheDocument();
  await expect.element(request).toHaveValue("Too bulky");
  expect(app.model()).toBe("local");
  // It shows what the draft no longer has.
  await expect.element(label).toHaveTextContent("Local onlyWithout your latest changes");
  // A sync that keeps the history drops this computer's result until the next one is there.
  const synced = { ...draftOf([], 62), revision: 65 };
  await act(() => app.cad.set({ draft: synced, ...rebuilt(null, 65) }));
  await act(() => app.cad.set({ shapeStoredAt: "2026-03-18T09:00:00.000Z" }));
  await expect.element(request).toHaveValue("Too bulky");
  expect(app.model()).toBe("local");

  // A sync that discards the changes starts the draft over, and there is nothing left to ask about.
  const startedOver = { ...draftOf([], 66), historySince: 66 };
  await act(() => app.cad.set({ draft: startedOver, ...rebuilt(rebuiltHere(62)) }));
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(request).not.toBeInTheDocument();
  // Nor does the next edit bring it back, for as long as its own shape is being built.
  const next = { ...draft, revision: 67, historySince: 66 };
  await act(() => app.cad.set({ draft: next, ...rebuilt(rebuiltHere(62), 67) }));
  await expect.element(button("3 changes")).toBeVisible();
  await expect.element(now).not.toHaveAttribute("aria-pressed", "true");
  expect(app.model()).toBe("synced");
  await act(() => app.cad.set(rebuilt(rebuiltHere(67))));
  await expect.poll(app.model, SLOW).toBe("local");
});

it("Y3 asks for Onshape's shape again once a sync has brought it back", async () => {
  await using app = await openPanel({ draft: draftOf([], 2) });
  await expect.poll(app.model, SLOW).toBe("synced");
  app.synced.isThere = false;
  await act(() => app.cad.set({ shapeStoredAt: null }));
  await expect.element(page.getByText("There is no model to show yet.")).toBeVisible();
  await act(() => app.cad.set({ partsWithoutShape: 35 }));
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent("Onshape gave no shape for the 35 parts of this Part Studio.");
  // The version is the same, so nothing else tells the panel.
  app.synced.isThere = true;
  await act(() => app.cad.set({ shapeStoredAt: "2026-03-18T08:00:00.000Z" }));
  await expect.poll(app.model, SLOW).toBe("synced");
});

it("says that the part is older than the robot, until a sync has brought it up to date", async () => {
  await using app = await openPanel({ draft: draftOf([], 2) });
  await expect.poll(app.model, SLOW).toBe("synced");
  const note = page.getByRole("alert");
  await expect.element(note).not.toBeInTheDocument();
  await act(() => app.cad.set({ isOlderThanRobot: true }));
  await expect
    .element(note)
    .toMatchTextContent("This part is older than the assembly. Sync to bring it up to date.");
  await page.screenshot({ path: "__screenshots__/cad-panel/part-older-than-robot.png" });
  // While it is being read, the sync says so.
  await act(() => app.cad.set({ syncing: true }));
  await expect.element(note).not.toBeInTheDocument();
  await act(() => app.cad.set({ syncing: false }));
  await expect.element(note).toBeVisible();
  await act(() => app.cad.set({ isOlderThanRobot: false }));
  await expect.element(note).not.toBeInTheDocument();
});

it("says so beside a send too, but not while main is newer because of that send", async () => {
  // There is no Sync beside a send.
  const note = page.getByText("This part is older than the assembly. Finish this send, then sync.");
  await using app = await openPanel({ draft, batch: ready, isOlderThanRobot: true });
  await expect.element(note).toBeVisible();
  await act(() => app.cad.set({ batch: batchOf({ _tag: "merging" }) }));
  await expect.element(note).not.toBeInTheDocument();
  await act(() => app.cad.set({ batch: batchOf({ _tag: "merged", ...merge }) }));
  await expect.element(page.getByRole("region", { name: "Merged" })).toBeVisible();
  await expect.element(note).not.toBeInTheDocument();
  // The card can stay open long after the part has the merge, and somebody can change it again.
  await act(() => app.cad.set({ draft: draftOf([], 4, MOVED) }));
  await expect.element(note).toBeVisible();
});

it("P6 offers to send nothing while a milestone is still on screen", async () => {
  await using app = await openPanel({
    draft: later,
    milestones: [milestoneOf("Gears", 2)],
    milestoneShapes: { "milestone-2": shapeOf(2) },
    ...rebuilt(rebuiltHere(30)),
  });
  const shown = page.getByRole("status").filter({ hasText: /^Gears · Local only/ });
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  // Only the live model stays while the next one loads. A kept picture goes at once.
  await expect.element(page.getByText(/^Loading the model/), SLOW).not.toBeInTheDocument();
  await expect.element(shown).toBeVisible();
  let answer = () => {};
  app.waiting.for = new Promise((resolve) => (answer = resolve));
  await main.click();
  await expect.element(main).toHaveAttribute("aria-pressed", "true");
  await expect.element(app.panel.getByText("Loading the model")).toBeVisible();
  expect(app.model()).toBe("milestone");
  await expect.element(shown).toBeVisible();
  await expect.element(comparison).toMatchTextContent(/Its shape is built/);
  await expect.element(button(/^Send to Onshape/)).not.toBeInTheDocument();

  answer();
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(shown).not.toBeInTheDocument();
  await expect.element(comparison).toMatchTextContent(/The model shows another shape/);
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
});

it("P8 P12 names a milestone for as long as it is on screen, whatever comes meanwhile", async () => {
  await using app = await openPanel({
    draft: later,
    milestones: [milestoneOf("Gears", 2)],
    milestoneShapes: { "milestone-2": shapeOf(2) },
    ...rebuilt(rebuiltHere(30)),
  });
  const shown = page.getByRole("status").filter({ hasText: /^Gears · Local only/ });
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  await expect.element(page.getByText(/^Loading the model/), SLOW).not.toBeInTheDocument();
  let answer = () => {};
  app.waiting.of = ["local"];
  app.waiting.for = new Promise((resolve) => (answer = resolve));

  // A sync has it built again, and the draft's shape is to take its place meanwhile.
  const manifest = { ...later.manifest!, syncedAt: "2026-03-18T10:00:00.000Z" };
  await act(() => app.cad.set({ draft: { ...later, manifest }, milestoneShapes: {} }));
  await expect.element(comparison).toMatchTextContent(/Building its shape\./);
  await expect.element(comparison).not.toMatchTextContent(/shows another one/);

  for (let revision = 31; revision < 60; revision += 1)
    await act(() =>
      app.cad.set({ draft: { ...later, manifest, revision }, ...rebuilt(rebuiltHere(revision)) }),
    );
  expect(app.model()).toBe("milestone");
  await expect.element(shown).toBeVisible();
  await expect.element(button(/^Send to Onshape/)).not.toBeInTheDocument();
  answer();
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(shown).not.toBeInTheDocument();
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
});

it("P9 keeps an open tool when a milestone has to be built again first", async () => {
  await using app = await openPanel({
    draft: draftOf([], 40),
    milestones: [milestoneOf("Gears", 2)],
    milestoneShapes: { "milestone-2": shapeOf(2) },
    ...rebuilt(rebuiltHere(40)),
  });
  await expect.poll(app.model, SLOW).toBe("synced");
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  await main.click();
  await expect.poll(app.model, SLOW).toBe("synced");
  const synced = draftOf([], 40);
  const manifest = { ...synced.manifest!, syncedAt: "2026-03-18T11:00:00.000Z" };
  await act(() => app.cad.set({ draft: { ...synced, manifest }, milestoneShapes: {} }));
  await expect.element(button("Add hole"), SLOW).toBeEnabled();
  await button("Add hole").click();
  await gears.click();
  await expect.element(button("Add hole")).toHaveAttribute("aria-pressed", "true");
  await act(() => app.cad.set({ milestoneShapes: { "milestone-2": shapeOf(2) } }));
  await expect.element(comparison).toMatchTextContent(/Press the milestone to see its own/);
  await expect.element(button("Add hole")).toHaveAttribute("aria-pressed", "true");
});

it("P11 does not call an older shape as last synced, whatever is chosen next", async () => {
  await using app = await openPanel({
    draft: draftOf([], 50),
    milestones: [milestoneOf("Gears", 2)],
    milestoneShapes: { "milestone-2": shapeOf(2) },
    ...rebuilt(rebuiltHere(50)),
  });
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(page.getByText(/^Loading the model/), SLOW).not.toBeInTheDocument();
  await expect.element(label).toHaveTextContent("Onshape Main");
  await expect
    .element(label.getByRole("img", { name: "Onshape Main. As last synced" }))
    .toBeVisible();
  let answer = () => {};
  app.waiting.of = ["synced", "milestone"];
  app.waiting.for = new Promise((resolve) => (answer = resolve));
  await act(() => app.cad.set({ draft: draftOf([], 51, MOVED) }));
  await expect.element(label).not.toBeInTheDocument();
  await gears.click();
  await expect.element(gears).toHaveAttribute("aria-pressed", "true");
  expect(app.model()).toBe("synced");
  await expect.element(label).not.toBeInTheDocument();
  answer();
  await expect.poll(app.model, SLOW).toBe("milestone");
});

it("never puts a milestone's shape beside what is known of another rebuild of it", async () => {
  await using app = await openPanel({
    draft: later,
    milestones: [milestoneOf("Gears", 2)],
    milestoneShapes: { "milestone-2": shapeOf(2) },
    ...rebuilt(rebuiltHere(30)),
  });
  const shown = page.getByRole("status").filter({ hasText: /^Gears · Local only/ });
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  await expect.element(shown).toHaveTextContent("Gears · Local only");
  await expect
    .element(shown.getByRole("img", { name: "Gears · Local only. Not checked by Onshape" }))
    .toBeVisible();
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  // Another window has it built again, and this time that ends early.
  app.replaced.add(shapeOf(2).modelId!);
  await act(() => app.cad.set({ milestoneShapes: { "milestone-2": shapeOf(2, "bolts") } }));
  await gears.click();
  await expect.element(shown, SLOW).toHaveTextContent("Gears · Local only3 features not shown");
  await expect.poll(app.model, SLOW).toBe("milestone");
  expect(app.cad.milestonesBuilding).toEqual(["milestone-2", "milestone-2"]);
});

it("keeps the draft's news and the way back to the draft apart from a milestone", async () => {
  await using app = await openPanel({
    draft: later,
    milestones: [milestoneOf("Gears", 2)],
    milestoneShapes: { "milestone-2": shapeOf(2) },
    ...rebuilt(rebuiltHere(30, "bolts")),
  });
  await gears.click();
  await expect.element(gears).toHaveAttribute("aria-pressed", "true");
  await expect.element(comparison).toMatchTextContent(/Its shape is built\./);
  await expect.element(gears).toHaveAccessibleName("Gears, a milestone");
  // Folded, only one line is left, and it would be about the draft.
  await button("Hide shapes").click();
  await expect.element(page.getByText("3 features cannot be shown here")).not.toBeInTheDocument();
  await button("Show shapes").click();
  // A branch comes first, and without it the user is back at the draft.
  await act(() => app.cad.set({ batch: ready }));
  await expect.element(branch).toHaveAttribute("aria-pressed", "true");
  await act(() => app.cad.set({ batch: null }));
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
});

it("never seems to send the milestone on screen to Onshape", async () => {
  const started = { ...later, manifest: null, baseFeatures: [] };
  await using app = await openPanel({
    draft: started,
    milestones: [milestoneOf("Gears", 2, { source: null })],
    milestoneShapes: { "milestone-2": shapeOf(2) },
    ...rebuilt(rebuiltHere(30)),
  });
  const ask = button(/^Send to Onshape/);
  await expect.element(ask).toBeVisible();
  await gears.click();
  await expect.element(gears).toHaveAttribute("aria-pressed", "true");
  await expect.element(ask).not.toBeInTheDocument();

  // A form that is open already keeps its link and does not send it.
  await now.click();
  await ask.click();
  const link = page.getByRole("textbox", { name: "Onshape Part Studio link" });
  await link.fill("https://cad.onshape.com/documents/d/w/w/e/e");
  await expect.element(button(/^Send to Onshape/)).toBeEnabled();
  // Nor while it is only held.
  await press("b");
  await expect.element(button(/^Send to Onshape/)).toBeDisabled();
  await letGo("b");
  await expect.element(button(/^Send to Onshape/)).toBeEnabled();
  await gears.click();
  await expect.element(gears).toHaveAttribute("aria-pressed", "true");
  await expect.element(button(/^Send to Onshape/)).toBeDisabled();
  await expect.element(page.getByText(/Choose Now to send your draft/)).toBeVisible();
  // Escape in the field is not for the cut.
  const cut = page.getByRole("group", { name: "Section" });
  await toolbar.getByRole("button", { name: "Section" }).click();
  await expect.element(cut).toBeVisible();
  await userEvent.click(link);
  await userEvent.keyboard("{Escape}");
  await expect.element(cut).toBeVisible();
  await cut.getByRole("button", { name: "Close section" }).click();
  await expect.element(cut).not.toBeInTheDocument();
  await userEvent.click(link);
  await userEvent.keyboard("{Enter}");
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/milestone-not-sent.png" });
  expect(app.cad.calls).toEqual([]);
  await now.click();
  await expect.element(button(/^Send to Onshape/)).toBeEnabled();
  await expect.element(link).toHaveValue("https://cad.onshape.com/documents/d/w/w/e/e");
});

it("H5 holding saves a name that is being typed, and leaves the list of changes open", async () => {
  const given = { count: 1, min: [0, 0, 0], max: [1, 1, 1] } as const;
  const spacer = { madeBy: OnshapeFeatureId.make("spacer"), nth: 0, given };
  const add = { _tag: "add-feature", feature: feature("spacer", "extrude", "spacer") } as const;
  const operations = [...CHANGES, { ...add, afterFeatureId: null }];
  const changed = draftOf(operations, 30);
  const workingFeatures = applyOperations(changed.baseFeatures, operations);
  await using app = await openPanel(
    {
      ...compared,
      draft: { ...changed, workingFeatures },
      ...rebuilt(rebuiltHere(30, null, { ownParts: [{ label: "Part 1", ...spacer }] })),
    },
    { on: threadWithHistory("thread-rename-hold", 1) },
  );
  await gears.click();
  await expect.poll(app.model, SLOW).toBe("milestone");
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  await button("4 changes").click();
  await button("Rename Part 1").click();
  await page.getByRole("textbox", { name: "Name of the part" }).fill("Mine");
  await hold.hover();
  const pointer = (type: string) => {
    const event = new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1 });
    hold.element().dispatchEvent(event);
  };
  // As a real press: the pointer first, and then the focus leaves the field.
  await act(() => {
    pointer("pointerdown");
    (hold.element() as HTMLElement).focus();
  });
  await expect.poll(app.model, SLOW).toBe("milestone");
  await expect.element(button(/^Send to Onshape/)).not.toBeInTheDocument();
  await act(() => pointer("pointerup"));
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Rename Mine")).toBeVisible();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  expect(app.cad.draft()?.partLooks).toEqual([{ ...spacer, name: "Mine" }]);
});

it("says so when the milestones cannot be read, instead of showing none", async () => {
  // Other threads keep their subscriptions, and a failed list stays failed until retried.
  const on = threadWithHistory("thread-broken-milestones", 1);
  await using _app = await openPanel(
    { onlyIn: on.id, draft: draftOf([], 30), milestones: null, ...rebuilt(rebuiltHere(30)) },
    { on },
  );
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent(/^Your milestones could not be loaded\./);
});
