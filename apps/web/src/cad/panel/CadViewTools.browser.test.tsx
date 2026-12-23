import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CAD_WS_METHODS,
  CadBatchId,
  type CadModelFile,
  CadRequestError,
  type CadReadModelInput,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { type Locator, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { batchOf, CHANGES, draftOf, installFakeCad, MOVED, SYNCED } from "../../../test/fakeCad";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { installFakeSocket } from "../../../test/fakeSocket";
import { drawAround } from "../../../test/drawAround";
import { act, render } from "../../../test/render";
import blockUrl from "../store/fixtures/block.cadm?url";
import type { CadViewer, Vec3 } from "../viewer/cadViewerTypes";
import { type CadEditSlotProps, cadPanelSlots } from "./slots";

// Failures these guard against: wrong numbers or units; a click that does two things, or none; controls
// that cover each other; undo that ignores the model; measuring that stays on; a misplaced hole without
// a warning; a request the user cannot see, or without what it is about; a hint deeper than the part, or
// one that outlives its tool.

// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- CI draws the real viewer in software, where one test took over 15 s, all of it drawing and not a hidden wait.
vi.setConfig({ testTimeout: 60_000 });

/** The viewer draws in software here, which can take seconds. */
const SLOW = { timeout: 20_000 };
const REACH = { timeout: 5_000 };
const thread = threadWithHistory("thread-tools", 1);
const button = (name: string | RegExp) => page.getByRole("button", { name });
/** The server has no rebuilt model for this batch. */
const NO_MODEL = "batch-without-model";
/** Its rebuilt model does not arrive. */
const SLOW_MODEL = "batch-with-slow-model";
/** Whether a click on it would reach it. */
const isOnTop = (locator: Locator) => {
  const { x, y, width, height } = locator.element().getBoundingClientRect();
  return locator.element().contains(document.elementFromPoint(x + width / 2, y + height / 2));
};
const plateDepth = page.getByRole("textbox", { name: "Plate Depth" });

installFakeSocket();

/** The block's file, with the feature "Plate" named as the maker of every face. */
async function blockMadeByPlate() {
  const file = await (await fetch(blockUrl)).arrayBuffer();
  const start = 8 + new DataView(file).getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(file.slice(8, start)));
  for (const part of header.parts) part.faceFeatureIds = part.faceIds.map(() => ["plate"]);
  const text = JSON.stringify(header);
  const json = new TextEncoder().encode(text.padEnd(Math.ceil(text.length / 4) * 4));
  const lead = file.slice(0, 8);
  new DataView(lead).setUint32(4, json.byteLength, true);
  return new Blob([lead, json, file.slice(start)]);
}

/** The app on a block of 80 by 60 by 30 mm, with the real viewer and the real editing layer. */
async function openBlock(width: number, revision = 1, theme: "dark" | "light" = "dark") {
  const stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment([thread]));
  const cad = stack.use(installFakeCad({ draft: draftOf([], revision) }));
  const block = await blockMadeByPlate();
  const relativeUrl = URL.createObjectURL(block);
  stack.defer(() => URL.revokeObjectURL(relativeUrl));
  stack.use(
    answerRpc(CAD_WS_METHODS.readModel, ({ source }: CadReadModelInput) =>
      source._tag === "batch" && source.batchId === SLOW_MODEL
        ? Effect.never
        : source._tag === "local" ||
            source._tag === "milestone" ||
            (source._tag === "batch" && source.batchId === NO_MODEL)
          ? Effect.fail(new CadRequestError({ reason: "no-model" }))
          : Effect.succeed({
              modelId: source._tag,
              source,
              microversionId: SYNCED,
              relativeUrl,
              byteLength: block.size,
            } satisfies CadModelFile),
    ),
  );
  const shown: { viewer: CadViewer | null } = { viewer: null };
  const shipped = { ...cadPanelSlots };
  stack.defer(() => void Object.assign(cadPanelSlots, shipped));
  const { EditLayer } = shipped;
  Object.assign(cadPanelSlots, {
    EditLayer: (props: CadEditSlotProps) => {
      shown.viewer = props.viewer;
      return <EditLayer {...props} />;
    },
  });

  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  localStorage.setItem(`t3code:preview-panel-width:${scopedThreadKey(ref)}`, String(width));
  localStorage.setItem("t3code:theme-appearance-mode", theme);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1500, 700);
  stack.defer(() => void useComposerDraftStore.setState({ draftsByThreadKey: {} }));
  useRightPanelStore.getState().open(ref, "cad");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  const panel = page.getByRole("region", { name: /^CAD/ });
  const canvas = page.elementLocator(panel.element().querySelector("canvas")!);
  return {
    cad,
    shown,
    panel,
    /** What waits in the chat box. */
    chat: () => useComposerDraftStore.getState().getComposerDraft(ref),
    isPanelOpen: () => {
      const panels = useRightPanelStore.getState().byThreadKey;
      return panels[scopedThreadKey(ref)]?.isOpen === true;
    },
    maximize: () => act(() => useRightPanelStore.getState().setMaximized(ref, true)),
    clickModel: () => canvas.click(),
    clickBesideModel: () => canvas.click({ position: { x: 8, y: 500 } }),
    /** Clicks a spot of the block, given in meters from its middle. */
    clickAt: (point: Vec3) => canvas.click({ position: shown.viewer!.project(point)! }),
    /** What the picture shows at a spot of the block, as red, green and blue up to 255. */
    colorAt: (point: Vec3) => {
      const picture = canvas.element() as HTMLCanvasElement;
      const { x, y } = shown.viewer!.project(point)!;
      const scale = picture.width / picture.clientWidth;
      const copy = new OffscreenCanvas(1, 1).getContext("2d")!;
      copy.drawImage(picture, -Math.round(x * scale), -Math.round(y * scale));
      const [red, green, blue] = copy.getImageData(0, 0, 1, 1).data;
      return { red: red!, green: green!, blue: blue! };
    },
    lookFromTop: async () => {
      await button("Views").click();
      await page.getByRole("menuitem", { name: "Top" }).click();
      await vi.waitFor(async () => {
        const viewer = shown.viewer!;
        expect(viewer.camera()?.elevation).toBeCloseTo(Math.PI / 2, 3);
        // Null while the camera still moves, when a click would land beside what it aims at.
        expect(await viewer.capture()).not.toBeNull();
      }, SLOW);
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it.each([
  ["narrow", 380],
  ["wide", 760],
] as const)("turns, fits and measures the model, %s", async (label, width) => {
  await using app = await openBlock(width);
  await app.lookFromTop();
  await app.clickModel();
  await expect.element(plateDepth, SLOW).toBeVisible();
  await button("Measure").click();
  await expect.element(page.getByText(/Click one or two faces or edges/)).toBeVisible();
  await expect.element(plateDepth).not.toBeInTheDocument();
  await app.clickModel();
  const measured = page.getByRole("status").filter({ hasText: "Area" });
  await expect.element(measured, SLOW).toMatchTextContent(/7\.44 in²/);
  await app.panel.screenshot({ path: `__screenshots__/cad-panel/tools-measure-${label}.png` });
  // The click measured, so it did not open the face's sizes for editing too.
  await expect.element(plateDepth).not.toBeInTheDocument();

  await button("Measure").click();
  await expect.element(measured).not.toBeInTheDocument();
  await button("Views").click();
  await expect.element(page.getByRole("menuitem", { name: "Isometric" })).toBeVisible();
  await page.screenshot({ path: `__screenshots__/cad-panel/tools-views-${label}.png` });
});

// A thread's revisions only go up, so the second run starts above where the first one ended.
it.each([
  ["narrow", 380, 11],
  ["wide", 760, 21],
] as const)("types a size on the model and applies it, %s", async (label, width, revision) => {
  await using app = await openBlock(width, revision);
  await app.lookFromTop();
  await app.clickModel();
  await expect.element(plateDepth, SLOW).toHaveFocus();
  await userEvent.keyboard("0.25{Enter}");

  await button("1 change").click();
  const changes = page.getByRole("list", { name: "Changes" });
  await expect.element(changes).toMatchTextContent(/Plate.*0\.1875 in 0\.25 in/);
  await expect.element(plateDepth).toHaveValue("0.25 in");
  await expect.element(page.getByText("The model does not show your changes yet.")).toBeVisible();
  await app.panel.screenshot({ path: `__screenshots__/cad-panel/edit-size-${label}.png` });
  await button("Apply").click();
  await expect
    .poll(() => app.cad.calls)
    .toMatchObject([{ method: "apply", input: { revision: revision + 1 } }]);
});

it("shows sizes in the unit the Part Studio uses", async () => {
  await using app = await openBlock(760);
  const inches = draftOf([], 2);
  const metric = JSON.parse(JSON.stringify(inches.workingFeatures).replaceAll(' in"', ' mm"'));
  await act(() => app.cad.set({ draft: { ...inches, workingFeatures: metric } }));
  await app.lookFromTop();
  await button("Measure").click();
  await app.clickModel();
  await expect
    .element(page.getByRole("status").filter({ hasText: "Area" }), SLOW)
    .toMatchTextContent(/4,800 mm²/);
});

it("measures an edge, then the distance to a second one", async () => {
  await using app = await openBlock(760);
  await app.lookFromTop();
  await button("Measure").click();
  await app.clickAt([-0.04, 0, 0.015]);
  await expect.element(page.getByText("Length 2.362 in"), SLOW).toBeInTheDocument();
  await app.clickAt([0.04, 0, 0.015]);
  await expect.element(page.getByText("Distance 3.15 in"), SLOW).toBeInTheDocument();
  await expect.element(page.getByText("Length 2.362 in")).not.toBeInTheDocument();
});

it.each([
  ["narrow", 380, 31],
  ["wide", 760, 41],
] as const)(
  "keeps every control in reach with a change pending, %s",
  async (label, width, revision) => {
    await using app = await openBlock(width, revision);
    await app.lookFromTop();
    await app.clickModel();
    await expect.element(plateDepth, SLOW).toHaveFocus();
    await userEvent.keyboard("0.25{Enter}");
    await expect.element(button("1 change")).toBeVisible();
    await expect.element(page.getByText("The model does not show your changes yet.")).toBeVisible();

    // Clicks fail here when something else lies over their target.
    await button("5 features").click(REACH);
    const card = page.getByRole("region", { name: "Features and variables" });
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/edit-card-${label}.png` });
    app.cad.refuse(new CadRequestError({ reason: "draft-has-edits" }));
    await button("Apply").click(REACH);
    const failed = page.getByText(/^Could not apply\./);
    await vi.waitFor(() => expect(isOnTop(failed)).toBe(true));
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/edit-card-failed-${label}.png` });
    await card.getByRole("button", { name: "Close" }).click(REACH);
    await expect.element(card).not.toBeInTheDocument();

    app.cad.refuseSaves(true);
    await button(/^Undo/).click(REACH);
    const refused = page.getByRole("alert").filter({ hasText: /The draft just changed/ });
    await expect.element(refused).toMatchTextContent(/The draft just changed somewhere else/);
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/edit-refused-${label}.png` });
    await refused.getByRole("button", { name: "Dismiss" }).click(REACH);
    await expect.element(refused).not.toBeInTheDocument();
    app.cad.refuseSaves(false);

    await app.clickBesideModel();
    await expect.element(plateDepth).not.toBeInTheDocument();
    await userEvent.keyboard("{Control>}z{/Control}");
    await expect.element(button("1 change")).not.toBeInTheDocument();
    expect(app.cad.calls).toMatchObject([{ method: "apply" }]);
  },
);

it.each([380, 580, 760])(
  "keeps the batch card and the feature list usable, %i px",
  async (width) => {
    await using app = await openBlock(width, 51);
    await act(() =>
      app.cad.set({
        draft: draftOf(CHANGES, 51),
        batch: batchOf({ _tag: "ready-to-merge", problems: [] }),
      }),
    );
    await expect.element(button("Merge 3 changes"), SLOW).toBeEnabled();
    await button("5 features").click(REACH);
    const card = page.getByRole("region", { name: "Features and variables" });
    await button("Synced").click(REACH);
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/ready-card-${width}.png` });
    await card.getByRole("button", { name: "Close" }).click(REACH);
    await button("Merge 3 changes").click(REACH);
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click(REACH);

    // The draft can still be edited here, but the toolbar's place is taken.
    app.cad.refuseSaves(true);
    await button("5 features").click(REACH);
    await card.getByRole("button", { name: /^Bolt holes/ }).click(REACH);
    await card.getByRole("button", { name: "Suppress Bolt holes" }).click(REACH);
    const refused = page.getByText(/The draft just changed somewhere else/);
    await expect.element(refused).toBeVisible();
    expect(app.panel.element().contains(refused.element())).toBe(false);
  },
);

it("warns before Merge about a new hole that is not where the user clicked", async () => {
  await using app = await openBlock(760);
  // The block stands in for what the hole's feature made, so a click at its middle was right.
  const clicked = (x: number) =>
    localStorage.setItem(
      "t3code:cad-hole-spots",
      JSON.stringify({ "hole-4": { point: [x, 0, 0.015], normal: [0, 0, 1] } }),
    );
  using _spots = { [Symbol.dispose]: () => localStorage.removeItem("t3code:cad-hole-spots") };
  const ready = (batchId: string) => ({
    draft: draftOf(CHANGES, 3),
    batch: batchOf(
      { _tag: "ready-to-merge", problems: [] },
      {
        batchId: CadBatchId.make(batchId),
        featureIds: { [OnshapeFeatureId.make("hole-4")]: OnshapeFeatureId.make("plate") },
      },
    ),
  });
  const warning = page.getByText("Not where you clicked: Hole 4. Check before merging.");

  clicked(0.03);
  await act(() => app.cad.set(ready("misplaced")));
  await expect.element(button("Merge 3 changes")).toBeVisible();
  await expect.element(warning, SLOW).toBeVisible();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/ready-misplaced-hole-wide.png" });
  // It must still be there when the user merges after comparing.
  await button("Synced").click();
  await expect.element(button("Synced")).toHaveAttribute("aria-pressed", "true");
  await vi.waitFor(() => expect(app.shown.viewer).not.toBeNull(), SLOW);
  await expect.element(warning).toBeVisible();
  // Main moved, so the same batch is built and checked again. That model has not been looked at.
  const { batch, ...rest } = ready("misplaced");
  await act(() => app.cad.set({ ...rest, batch: { ...batch, checkedBranch: MOVED } }));
  await expect.element(button("With changes")).toHaveAttribute("aria-pressed", "true");
  await expect.element(warning, SLOW).toBeVisible();
  await vi.waitFor(() => expect(app.shown.viewer).not.toBeNull(), SLOW);

  clicked(0);
  const measured = vi.spyOn(app.shown.viewer!, "boundsOf");
  await act(() => app.cad.set(ready("well-placed")));
  await vi.waitFor(() => expect(measured).toHaveBeenCalled(), SLOW);
  await act(() => Promise.all(measured.mock.results.map(({ value }) => value)));
  measured.mockRestore();
  await expect.element(warning).not.toBeInTheDocument();
  await expect.element(button("Merge 3 changes")).toBeVisible();

  await act(() => app.cad.set(ready(NO_MODEL)));
  await expect
    .element(
      page.getByText("Weaver could not check where the new holes landed. Look before merging."),
      SLOW,
    )
    .toBeVisible();
  await expect.element(button("Merge 3 changes")).toBeEnabled();

  const held = page.getByText("You can merge once the rebuilt model has loaded and been checked.");
  await act(() => app.cad.set(ready(SLOW_MODEL)));
  await expect.element(held).toBeVisible();
  await expect.element(button("Merge 3 changes")).toBeDisabled();
  await expect.element(button("Discard")).toBeEnabled();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/ready-waiting-wide.png" });
  // Comparing models is no way around the check.
  await button("Synced").click();
  await vi.waitFor(() => expect(app.shown.viewer).not.toBeNull(), SLOW);
  await expect.element(button("Merge 3 changes")).toBeDisabled();
  await expect.element(held).toBeVisible();
  clicked(0.03);
  await act(() => app.cad.set(ready("misplaced-again")));
  await expect.element(warning, SLOW).toBeVisible();
  await expect.element(button("Merge 3 changes")).toBeEnabled();
  await expect.element(held).not.toBeInTheDocument();
});

it("stops measuring while the toolbar is away", async () => {
  await using app = await openBlock(760);
  const measured = page.getByRole("status").filter({ hasText: "Area" });
  await button("Measure").click();
  await app.clickModel();
  await expect.element(measured, SLOW).toBeVisible();

  await act(() =>
    app.cad.set({ draft: draftOf(CHANGES, 3), batch: batchOf({ _tag: "checking" }) }),
  );
  await expect.element(button("Measure")).not.toBeInTheDocument();
  await expect.element(measured).not.toBeInTheDocument();

  await act(() => app.cad.set({ draft: draftOf([], 4), batch: null }));
  await expect.element(button("Measure"), SLOW).toHaveAttribute("aria-pressed", "true");
  await expect.element(measured).not.toBeInTheDocument();
});

it.each([
  ["narrow", 380, 31],
  ["wide", 760, 41],
] as const)("asks about a circled area in the chat box, %s", async (label, width, revision) => {
  await using app = await openBlock(width, revision);
  await act(() => app.cad.set({ draft: draftOf(CHANGES, revision + 1) }));
  await app.lookFromTop();
  // Both lists stay open, and neither may cover the request.
  await button(/^\d+ features$/).click(REACH);
  await button("3 changes").click(REACH);
  await button("Circle an area to ask about").click(REACH);
  const box = app.panel.element().querySelector("canvas")!.getBoundingClientRect();
  const middle = app.shown.viewer!.project([0, 0, 0.015])!;
  const at = (dx: number, dy: number) => ({ x: box.x + middle.x + dx, y: box.y + middle.y + dy });
  await drawAround(at(-20, -20), at(20, 20));
  await expect.element(page.getByText("Faces: 1, edges: 0"), SLOW).toBeVisible();
  const request = page.getByRole("textbox", { name: "Request" });
  await expect.element(request).toHaveFocus();
  await request.click(REACH);
  await userEvent.keyboard("Thinner here");
  await app.panel.screenshot({ path: `__screenshots__/cad-panel/ask-area-${label}.png` });
  await button("Add to chat").click(REACH);

  await expect.element(page.getByText("Circled area")).toBeVisible();
  await expect.poll(() => app.chat()?.prompt).toMatch(/\[Circled area\]\(.+\) Thinner here/);
  expect(app.chat()?.threadContexts).toMatchObject([
    { kind: "cad", features: [{ featureId: "plate" }], source: { microversionId: SYNCED } },
  ]);
  expect(app.isPanelOpen()).toBe(true);
});

it.each([
  ["in a narrow window", 900, false],
  ["maximized in a narrow window", 900, true],
  ["maximized in a wide window", 1500, true],
] as const)("shows the chat box a request went to, %s", async (_label, width, isMaximized) => {
  await using app = await openBlock(760);
  await page.viewport(width, 700);
  if (isMaximized) await app.maximize();
  await vi.waitFor(() => expect(app.shown.viewer).not.toBeNull(), SLOW);
  await app.lookFromTop();
  await app.clickModel();
  await button("Ask about this").click(REACH);
  await expect.poll(() => app.chat()?.threadContexts.length).toBe(1);
  // Whatever is typed next goes where the user sees it.
  await expect
    .poll(() => document.activeElement?.closest("[data-chat-column]") !== null)
    .toBe(true);
  await userEvent.keyboard("Thinner");
  await expect.poll(() => app.chat()?.prompt).toMatch(/Thinner/);
  await expect.element(page.getByText("Face of Plate")).toBeVisible();
  expect(app.isPanelOpen()).toBe(width === 1500);
});

it.each([
  ["dark", 380, 51],
  ["light", 760, 61],
] as const)("tints what a new hole cuts away, %s", async (theme, width, revision) => {
  await using app = await openBlock(width, revision, theme);
  // The thread still has the view that the test before left, for a panel of another width.
  await button("Views").click();
  await page.getByRole("menuitem", { name: "Isometric" }).click();
  await vi.waitFor(async () => expect(await app.shown.viewer!.capture()).not.toBeNull(), SLOW);
  const drawn = vi.spyOn(app.shown.viewer!, "setHint");
  await button("Add hole").click();
  await app.clickAt([0.02, 0.01, 0.015]);
  await page.getByRole("textbox", { name: "Diameter" }).fill("0.5 in");
  await expect.element(page.getByText("Red is cut away, right through"), SLOW).toBeVisible();
  // The block is 30 mm thick, which only the model knows.
  const through = drawn.mock.lastCall?.[0];
  expect(through).toHaveLength(1);
  expect(through![0]).toMatchObject({ effect: "cut" });
  expect(through![0]!.along[2]).toBeCloseTo(-0.03, 5);
  // The clicked face is blue, so only the hint makes a spot inside the hole more red than that.
  const inHole = () => app.colorAt([0.023, 0.01, 0.015]);
  await vi.waitFor(() => expect(inHole().red).toBeGreaterThan(inHole().blue), SLOW);
  await app.panel.screenshot({ path: `__screenshots__/cad-panel/hint-hole-${theme}.png` });

  await button("Extrude a face").click();
  await app.clickAt([0.02, 0.01, 0.015]);
  await page.getByRole("textbox", { name: "Depth" }).fill("10 mm");
  await expect.element(page.getByText("Green is added"), SLOW).toBeVisible();
  const onFace = () => app.colorAt([0.03, -0.02, 0.015]);
  await vi.waitFor(() => expect(onFace().green - onFace().red).toBeGreaterThan(50), SLOW);
  await app.panel.screenshot({ path: `__screenshots__/cad-panel/hint-extrude-${theme}.png` });
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("Green is added")).not.toBeInTheDocument();
  expect(drawn).toHaveBeenLastCalledWith(null);
  await vi.waitFor(() => expect(onFace().green - onFace().red).toBeLessThan(50), SLOW);
});
