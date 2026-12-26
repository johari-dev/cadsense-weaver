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
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { cdp, type Locator, page, userEvent } from "vite-plus/test/browser";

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
import { applyOperations } from "../edit/cadFeatures";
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
const OTHER = threadWithHistory("thread-tools-other", 1);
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

/** The block's file, with "Plate" named as the maker of every face. Null as in files that do not say what is solid. */
async function blockMadeByPlate(isSolid: boolean | null) {
  const file = await (await fetch(blockUrl)).arrayBuffer();
  const start = 8 + new DataView(file).getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(file.slice(8, start)));
  for (const part of header.parts)
    Object.assign(part, {
      faceFeatureIds: part.faceIds.map(() => ["plate"]),
      ...(isSolid !== null && { isSolid }),
    });
  const text = JSON.stringify(header);
  const json = new TextEncoder().encode(text.padEnd(Math.ceil(text.length / 4) * 4));
  const lead = file.slice(0, 8);
  new DataView(lead).setUint32(4, json.byteLength, true);
  return new Blob([lead, json, file.slice(start)]);
}

/** The app on a block of 80 by 60 by 30 mm, with the real viewer and the real editing layer. */
async function openBlock(
  width: number,
  revision = 1,
  theme: "dark" | "light" = "dark",
  isSolid: boolean | null = true,
) {
  const stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment([thread, OTHER]));
  const cad = stack.use(installFakeCad({ draft: draftOf([], revision) }));
  const block = await blockMadeByPlate(isSolid);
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
              // The app keeps models from one test to the next, and an id always means the same file.
              modelId: isSolid === null ? `${source._tag}-older` : source._tag,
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
    goToOther: async () => {
      const other = scopeThreadRef(ENVIRONMENT_ID, OTHER.id);
      useRightPanelStore.getState().open(other, "cad");
      await act(() => router.navigate({ href: `/${ENVIRONMENT_ID}/${OTHER.id}` }));
    },
    isPanelOpen: () => {
      const panels = useRightPanelStore.getState().byThreadKey;
      return panels[scopedThreadKey(ref)]?.isOpen === true;
    },
    close: () => act(() => useRightPanelStore.getState().close(ref)),
    reopen: () => act(() => useRightPanelStore.getState().open(ref, "cad")),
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

it.each([
  ["narrow", 380],
  ["wide", 760],
] as const)(
  "shows the model in clay until it is turned off, also next time, %s",
  async (label, width) => {
    onTestFinished(() => localStorage.removeItem("t3code:cad-clay-view"));
    /** How far a spot on top of the block is from gray. */
    const colorfulness = (app: Awaited<ReturnType<typeof openBlock>>) => {
      const { red, green, blue } = app.colorAt([0.03, 0.02, 0.015]);
      return Math.max(red, green, blue) - Math.min(red, green, blue);
    };
    const clay = button("Clay view");
    {
      await using app = await openBlock(width);
      await app.lookFromTop();
      await expect.element(clay).toHaveAttribute("aria-pressed", "false");
      const before = app.colorAt([0.03, 0.02, 0.015]);
      await clay.click();
      await expect.element(clay).toHaveAttribute("aria-pressed", "true");
      await vi.waitFor(() => expect(app.shown.viewer!.isClay()).toBe(true), SLOW);
      await vi.waitFor(() => expect(app.colorAt([0.03, 0.02, 0.015])).not.toEqual(before), SLOW);
      expect(colorfulness(app)).toBeLessThan(30);
      await app.panel.screenshot({ path: `__screenshots__/cad-panel/clay-${label}.png` });
    }
    await using app = await openBlock(width);
    await expect.element(clay).toHaveAttribute("aria-pressed", "true");
    expect(app.shown.viewer!.isClay()).toBe(true);
    // Another tab turns it off while no panel shows the model here.
    const viewer = app.shown.viewer!;
    await app.close();
    localStorage.setItem("t3code:cad-clay-view", "false");
    window.dispatchEvent(new StorageEvent("storage", { key: "t3code:cad-clay-view" }));
    expect(viewer.isClay()).toBe(false);
    await app.reopen();
    await expect.element(clay, SLOW).toHaveAttribute("aria-pressed", "false");
  },
);

it.each([380, 760])(
  "zooms under the floating tools and picks beside them, %i px",
  async (width) => {
    await using app = await openBlock(width);
    await app.lookFromTop();
    const viewer = app.shown.viewer!;
    const canvas = viewer.canvas;
    const area = canvas.getBoundingClientRect();
    const panel = app.panel.element().getBoundingClientRect();
    const rail = page
      .getByRole("toolbar", { name: "Model tools" })
      .element()
      .getBoundingClientRect();
    expect(area.left).toBe(panel.left);
    expect(area.right).toBe(panel.right);
    const x = rail.left + rail.width / 2;
    const y = area.top + area.height / 2;
    expect(document.elementFromPoint(x, rail.top - 2)).toBe(canvas);
    expect(document.elementFromPoint(x, rail.bottom + 2)).toBe(canvas);
    expect(document.elementFromPoint(rail.left - 2, y)).toBe(canvas);
    expect(document.elementFromPoint(rail.right + 2, y)).toBe(canvas);

    const edge = () => viewer.project([-0.04, 0, 0.015])!.x + area.left;
    expect(edge()).toBeGreaterThan(rail.right);
    canvas.dispatchEvent(
      new WheelEvent("wheel", {
        clientX: area.left + area.width / 2,
        clientY: y,
        deltaY: -500,
        cancelable: true,
      }),
    );
    await vi.waitFor(async () => {
      expect(edge()).toBeLessThan(area.left);
      expect(await viewer.capture()).not.toBeNull();
    }, SLOW);
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/floating-tools-${width}.png` });
    await page
      .elementLocator(canvas)
      .click({ position: { x: rail.right + 2 - area.left, y: y - area.top } });
    await expect.element(plateDepth, SLOW).toBeVisible();
    expect(plateDepth.element().getBoundingClientRect().left).toBeGreaterThan(rail.right);
  },
);

it("starts a touch beside the tools on the model or the circle", async () => {
  await using app = await openBlock(380);
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  onTestFinished(async () => {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  });
  const tools = page.getByRole("toolbar", { name: "Model tools" });
  await vi.waitFor(() =>
    expect(button("Measure").element().getBoundingClientRect().width).toBeGreaterThanOrEqual(44),
  );
  // Chromium can send a touch to a nearby button even where elementFromPoint finds the canvas.
  const touchBesideTools = async (surface: Element) => {
    const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const buttonBox = button("Measure").element().getBoundingClientRect();
    const point = {
      x: frame.left + tools.element().getBoundingClientRect().right + 2,
      y: frame.top + buttonBox.top + buttonBox.height / 2,
    };
    const hit = vi.fn();
    surface.addEventListener("pointerdown", hit, { once: true });
    await cdp().send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await cdp().send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    expect(hit).toHaveBeenCalledOnce();
  };
  await touchBesideTools(app.shown.viewer!.canvas);
  await button("Circle an area to ask about").click();
  await touchBesideTools(page.getByTestId("cad-circle").element());
});

it("keeps every tool within reach in a small window", async () => {
  await using _app = await openBlock(380);
  await page.viewport(400, 700);
  onTestFinished(() => page.viewport(1500, 700));
  // Here the panel opens over the page, and so is mounted again.
  const sheet = page.getByRole("dialog");
  const tools = sheet.getByRole("toolbar", { name: "Model tools" });
  await expect.element(tools.getByRole("button", { name: "Clay view" }), SLOW).toBeEnabled();
  await vi.waitFor(() => {
    const bar = tools.element();
    const panel = sheet.element().getBoundingClientRect();
    const buttons = [...bar.querySelectorAll("button")];
    expect(buttons.length).toBeGreaterThan(11);
    for (const each of buttons) {
      const { left, right, bottom } = each.getBoundingClientRect();
      expect(left).toBeGreaterThanOrEqual(Math.max(panel.left, 0));
      expect(right).toBeLessThanOrEqual(Math.min(panel.right, 400));
      expect(bottom).toBeLessThanOrEqual(Math.min(panel.bottom, 700));
    }
  }, SLOW);
  await page.screenshot({ path: "__screenshots__/cad-panel/tools-small-window.png" });

  // Short enough that the last tools start outside the rail. Focus must scroll them into view.
  await page.viewport(400, 340);
  const select = tools.getByRole("button", { name: "Select" });
  const redo = tools.getByRole("button", { name: /^Redo/ });
  await expect.element(tools).toHaveAttribute("aria-orientation", "vertical");
  await vi.waitFor(() =>
    expect(tools.element().scrollHeight).toBeGreaterThan(tools.element().clientHeight),
  );
  await select.click();
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(redo).toHaveFocus();
  await vi.waitFor(() => expect(isOnTop(redo)).toBe(true));
  await sheet.getByRole("button", { name: "5 features" }).click();
  const list = sheet.getByRole("region", { name: "Features and variables" });
  expect(list.element().getBoundingClientRect().left).toBeGreaterThan(
    tools.element().getBoundingClientRect().right,
  );
  await page.screenshot({ path: "__screenshots__/cad-panel/tools-short-window.png" });
  await redo.element().focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(select).toHaveFocus();
  await vi.waitFor(() => expect(isOnTop(select)).toBe(true));

  const views = tools.getByRole("button", { name: "Views" });
  await views.element().focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(tools.getByRole("button", { name: "Add hole" })).toHaveFocus();
  await userEvent.keyboard("{ArrowUp}{Enter}");
  await expect.element(page.getByRole("menuitem", { name: "Top" })).toBeVisible();
  await userEvent.keyboard("{Escape}");

  const touch = (enabled: boolean) =>
    cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  await touch(true);
  onTestFinished(async () => {
    await touch(false);
  });
  await vi.waitFor(() => {
    const bar = tools.element();
    const box = select.element().getBoundingClientRect();
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(bar.scrollWidth).toBe(bar.clientWidth);
    const canvas = sheet.element().querySelector("canvas")!;
    const rail = bar.getBoundingClientRect();
    expect(rail.left).toBeGreaterThan(canvas.getBoundingClientRect().left);
    expect(document.elementFromPoint(rail.left - 2, box.top + box.height / 2)).toBe(canvas);
    expect(isOnTop(list.getByRole("button", { name: "Close" }))).toBe(true);
  });
  await page.screenshot({ path: "__screenshots__/cad-panel/tools-touch.png" });
});

// A thread's revisions only go up, so the second run starts above where the first one ended.
it.each([
  ["narrow", 380, 11],
  ["wide", 760, 21],
] as const)("types a size on the model and sends it, %s", async (label, width, revision) => {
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
  await button("Send to Onshape and merge").click();
  await expect
    .poll(() => app.cad.calls)
    .toMatchObject([{ method: "apply", input: { revision: revision + 1 } }]);
});

it("P2 Send takes along the size that its click saves, and nothing goes with one that is wrong", async () => {
  await using app = await openBlock(760, 61);
  await app.lookFromTop();
  await app.clickModel();
  await expect.element(plateDepth, SLOW).toHaveFocus();
  await userEvent.keyboard("0.25{Enter}");
  await expect.element(button("1 change")).toBeVisible();
  // Left by the click alone, first with something that is no size.
  await plateDepth.fill("0.3 apples");
  await button("Send to Onshape and merge").click();
  await expect.element(page.getByText(/was not saved in time, so nothing was sent/)).toBeVisible();
  expect(app.cad.calls).toEqual([]);
  await plateDepth.fill("0.3 in");
  await button("Send to Onshape and merge").click();
  await expect
    .poll(() => app.cad.calls)
    .toMatchObject([{ method: "apply", input: { revision: 63, mergesWhenClean: true } }]);
  expect(app.cad.now().draft?.revision).toBe(63);
});

it("P2 an edit made while the last one is still being saved stops the send", async () => {
  await using app = await openBlock(760, 71);
  await app.lookFromTop();
  await app.clickModel();
  await expect.element(plateDepth, SLOW).toHaveFocus();
  await userEvent.keyboard("0.25{Enter}");
  await button("1 change").click();
  const changes = page.getByRole("list", { name: "Changes" });
  await expect.element(changes).toMatchTextContent(/0\.25 in/);
  const answer = Promise.withResolvers<void>();
  app.cad.answerSaves(answer.promise);
  await plateDepth.fill("0.3 in");
  await button("Send to Onshape and merge").click();
  // The save is on the screen, and its answer is still on the way.
  await expect.element(changes).toMatchTextContent(/0\.3 in/);
  await userEvent.keyboard("{ArrowDown}");
  answer.resolve();
  await expect.element(page.getByText(/was not saved in time, so nothing was sent/)).toBeVisible();
  expect(app.cad.calls).toEqual([]);
});

it("P2 a save that is never answered ends the send after a while", async () => {
  await using app = await openBlock(760, 81);
  await app.lookFromTop();
  await app.clickModel();
  await expect.element(plateDepth, SLOW).toHaveFocus();
  await userEvent.keyboard("0.25{Enter}");
  await expect.element(button("1 change")).toBeVisible();
  const answer = Promise.withResolvers<void>();
  app.cad.answerSaves(answer.promise);
  await plateDepth.fill("0.3 in");
  await button("Send to Onshape and merge").click();
  await expect
    .element(page.getByText(/was not saved in time, so nothing was sent/), { timeout: 20_000 })
    .toBeVisible();
  expect(app.cad.calls).toEqual([]);
  // The next click does not wait for that answer again. It sends what is on screen.
  await plateDepth.click();
  await userEvent.keyboard("{Escape}{Escape}");
  await expect.element(plateDepth).not.toBeInTheDocument();
  await button("Send to Onshape and merge").click();
  await expect
    .poll(() => app.cad.calls, { timeout: 5_000 })
    .toMatchObject([{ method: "apply", input: { revision: 83 } }]);
  answer.resolve();
});

it("P2 an agent's edit that comes between the user's own does not go with them", async () => {
  await using app = await openBlock(760, 101);
  await app.lookFromTop();
  await app.clickModel();
  await expect.element(plateDepth, SLOW).toHaveFocus();
  const answer = Promise.withResolvers<void>();
  app.cad.answerSaves(answer.promise);
  await userEvent.keyboard("0.25{Enter}");
  await expect.element(button("1 change")).toBeVisible();
  // This one waits for the answer to the first.
  await plateDepth.fill("0.3 in");
  await button("Send to Onshape and merge").click();
  const { draft } = app.cad.now();
  expect(draft?.revision).toBe(102);
  const bore = CHANGES.slice(1, 2);
  const workingFeatures = applyOperations(draft!.workingFeatures, bore);
  const operations = [...draft!.operations, ...bore];
  await act(() =>
    app.cad.set({ draft: { ...draft!, revision: 103, workingFeatures, operations } }),
  );
  await expect.element(button("2 changes")).toBeVisible();
  answer.resolve();
  await expect.poll(() => app.cad.now().draft?.revision).toBe(104);
  // The server refuses a revision that is not the newest, so nothing goes.
  await expect
    .poll(() => app.cad.calls)
    .toMatchObject([{ method: "apply", input: { revision: 102 } }]);
});

it("P2 what was saved in one thread changes nothing about the Send of another", async () => {
  await using app = await openBlock(760, 111);
  await app.lookFromTop();
  await app.clickModel();
  await expect.element(plateDepth, SLOW).toHaveFocus();
  await userEvent.keyboard("0.25{Enter}");
  await expect.element(button("1 change")).toBeVisible();
  expect(app.cad.now().draft?.revision).toBe(112);
  await app.goToOther();
  // In the other thread the user sees 111. By the click there can be a 112 that they have not seen.
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 111) }));
  await expect.element(button("3 changes")).toBeVisible();
  await button("Send to Onshape and merge").click();
  await expect
    .poll(() => app.cad.calls)
    .toMatchObject([{ method: "apply", input: { threadId: OTHER.id, revision: 111 } }]);
});

it("P2 a new part does not go to its link without a size that is still open", async () => {
  await using app = await openBlock(760, 91);
  // As a part that was made here. It keeps the shape on screen.
  const { draft } = app.cad.now();
  await act(() =>
    app.cad.set({ draft: { ...draft!, manifest: null, baseFeatures: [], operations: CHANGES } }),
  );
  await app.lookFromTop();
  await app.clickModel();
  await expect.element(plateDepth, SLOW).toBeVisible();
  const link = "https://cad.onshape.com/documents/1/w/2/e/3";
  await button(/^Send to Onshape/).click();
  const field = page.getByRole("textbox", { name: "Onshape Part Studio link" });
  await field.fill(link);
  await plateDepth.fill("0.3 apples");
  await button(/^Send to Onshape/).click();
  await expect.element(page.getByText(/was not saved in time, so nothing was sent/)).toBeVisible();
  expect(app.cad.calls).toEqual([]);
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

it.each([380, 760])("measures an edge, then the distance to a second one, %i px", async (width) => {
  await using app = await openBlock(width);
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
    await button("Send to Onshape and merge").click(REACH);
    const failed = page.getByText(/^Could not send\./);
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

    // The draft can still be edited here, but the editing tools are hidden.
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

// The tools during and after a send. The failures (T1 to T8) are in the lane's list.
const EDITING = ["Add hole", "Extrude a face"];
it("T2 T3 T4 T8 looks at the part during a send, and edits nothing", async () => {
  await using app = await openBlock(760);
  const measured = page.getByRole("status").filter({ hasText: "Area" });
  for (const name of EDITING) await expect.element(button(name)).toBeEnabled();
  await button("Measure").click();
  await app.clickModel();
  await expect.element(measured, SLOW).toBeVisible();

  await act(() =>
    app.cad.set({
      draft: draftOf(CHANGES, 3),
      batch: batchOf({ _tag: "checking" }, { agreed: {} }),
    }),
  );
  await expect.element(button("Stop")).toBeVisible();
  await expect.element(button("Measure")).toHaveAttribute("aria-pressed", "true");
  for (const name of [...EDITING, /^Undo/, /^Redo/])
    await expect.element(button(name)).toBeDisabled();
  const { calls } = app.cad;
  const before = calls.length;
  await userEvent.keyboard("{Control>}z{/Control}");
  expect(calls).toHaveLength(before);
  for (const name of ["Section", "Views"]) await expect.element(button(name)).toBeEnabled();
  // It is on, so Escape is for it and does not stop the agent.
  const used: Array<boolean> = [];
  const listen = (event: KeyboardEvent) => used.push(event.defaultPrevented);
  window.addEventListener("keydown", listen);
  onTestFinished(() => window.removeEventListener("keydown", listen));
  await userEvent.keyboard("{Escape}");
  expect(used).toEqual([true]);
  await expect.element(button("Measure")).toHaveAttribute("aria-pressed", "false");
});

it.each([
  ["narrow", 380, 21],
  ["wide", 760, 24],
] as const)(
  "T1 T5 T6 has every tool back once a send is over, %s",
  async (label, width, revision) => {
    await using app = await openBlock(width, revision);
    await act(() =>
      app.cad.set({
        draft: draftOf([], revision + 1, MOVED),
        batch: batchOf(
          { _tag: "merged", mergedInto: SYNCED, microversionId: MOVED, unchecked: false },
          { branchWorkspaceId: null },
        ),
      }),
    );
    await expect.element(button("Done")).toBeVisible();
    for (const name of EDITING) await expect.element(button(name), SLOW).toBeEnabled();
    await expect.element(button("Measure")).toBeEnabled();
    await button("Add hole").click();
    // What to do next is said beside the card and not under it.
    const next = page.getByRole("status").filter({ hasText: /^Click a flat face/ });
    await expect.element(next).toBeVisible();
    await vi.waitFor(() => expect(isOnTop(next)).toBe(true));
    await vi.waitFor(() => expect(isOnTop(button("Done"))).toBe(true));
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/tools-after-send-${label}.png` });
  },
);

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
    await button("Send to Onshape and merge").click(REACH);
    const failed = page.getByText(/^Could not send\./);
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

    // The draft can still be edited here, but the editing tools are hidden.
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
  // It waits to go on, so Escape is not for it.
  const used: Array<boolean> = [];
  const listen = (event: KeyboardEvent) => used.push(event.defaultPrevented);
  window.addEventListener("keydown", listen);
  onTestFinished(() => window.removeEventListener("keydown", listen));
  await userEvent.keyboard("{Escape}");
  expect(used).toEqual([false]);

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
  // The outline went around the middle of the plate's top, in the viewer and in the message.
  const [record] = app.chat()!.threadContexts;
  const spots = record?.kind === "cad" ? record.spots : undefined;
  expect(spots).toHaveLength(1);
  const { middle: spot, min, max } = spots![0]!;
  for (const [axis, value] of [0, 0, 15].entries())
    expect(Math.abs(spot[axis]! - value)).toBeLessThan(1);
  const [wide, tall] = [max[0]! - min[0]!, max[1]! - min[1]!];
  expect(wide).toBeGreaterThan(1);
  expect(Math.abs(wide / tall - 1)).toBeLessThan(0.15);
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
  // Whatever is typed next goes where the user sees it. The chat box takes the focus on the next
  // frame, which comes late while the model is drawn again for the smaller panel.
  await expect
    .poll(() => document.activeElement?.closest("[data-chat-column]") !== null, SLOW)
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

it.each([
  ["narrow", 380, "dark"],
  ["wide", 760, "light"],
] as const)("cuts the model open and drags the cut, %s", async (label, width, theme) => {
  await using app = await openBlock(width, 1, theme);
  const viewer = app.shown.viewer!;
  const picture = (name: string) =>
    app.panel.screenshot({ path: `__screenshots__/cad-panel/section-${name}-${label}.png` });
  /** The cut has a blue tint, and the block is gray. */
  const isCutAt = (point: Vec3) =>
    vi.waitFor(() => {
      const { red, blue } = app.colorAt(point);
      expect(blue - red).toBeGreaterThan(40);
    }, SLOW);
  const bar = page.getByRole("group", { name: "Section" });
  const grip = page.getByRole("slider", { name: "Position of the cut" });

  // From the front right, whatever another test looked at last.
  viewer.setView("isometric");
  await vi.waitFor(async () => {
    expect(viewer.camera()!.azimuth).toBeCloseTo(-Math.PI / 4, 3);
    expect(await viewer.capture()).not.toBeNull();
  }, SLOW);
  const { target } = viewer.camera()!;
  // Through the middle, facing the user.
  await button("Section").click();
  await expect.element(bar).toMatchTextContent(/Cut 0 in/);
  await isCutAt([0, 0.02, -0.005]);
  await picture("opened");
  await button("Cut across Y").click();
  await isCutAt([-0.03, 0, -0.005]);
  await expect.element(button("Cut across Y")).toHaveAttribute("aria-pressed", "true");
  await button("Cut across X").click();
  await isCutAt([0, 0.02, -0.005]);

  const canvas = page.elementLocator(viewer.canvas);
  await userEvent.dragAndDrop(grip, canvas, {
    force: true,
    targetPosition: viewer.project([0.01, 0, 0])!,
  });
  // 10 mm. In one jump, perspective makes it a little more.
  await expect.element(bar).toMatchTextContent(/Cut 0\.(39|40)\d* in/);
  await isCutAt([0.01, 0.02, -0.005]);
  await picture("dragged");
  await grip.element().focus();
  await userEvent.keyboard("{Home}{ArrowUp}");
  await expect.element(bar).toMatchTextContent(/Cut 1\.509 in/);
  await userEvent.keyboard("{End}");
  await expect.element(bar).toMatchTextContent(/Cut 1\.559 in/);

  // The other half, seen from its own side.
  await button("Turn around").click();
  await vi.waitFor(() => expect(viewer.camera()!.azimuth).toBeCloseTo((-3 * Math.PI) / 4, 2), SLOW);
  await isCutAt([0.0396, 0.02, -0.005]);
  for (const axis of [0, 1, 2] as const)
    expect(viewer.camera()!.target[axis]).toBeCloseTo(target[axis], 6);
  await picture("turned");
  await userEvent.keyboard("{Escape}");
  await expect.element(bar).not.toBeInTheDocument();
  await expect.element(button("Section")).toHaveAttribute("aria-pressed", "false");
  // Pictures of the model are kept again.
  await vi.waitFor(async () => expect(await viewer.capture()).not.toBeNull(), SLOW);
});

it.each([
  ["narrow", 380, 71],
  ["wide", 760, 101],
] as const)(
  "keeps the cut while the user compares versions, %s",
  async (label, width, revision) => {
    await using app = await openBlock(width, revision, "light", null);
    app.shown.viewer!.setView("isometric");
    await vi.waitFor(async () => expect(await app.shown.viewer!.capture()).not.toBeNull(), SLOW);
    const bar = page.getByRole("group", { name: "Section" });
    const hollow = page.getByText("Parts look hollow until the next change from Onshape.");
    await button("Section").click();
    await expect.element(hollow).toBeVisible();
    await page.getByRole("slider", { name: "Position of the cut" }).element().focus();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(bar).toMatchTextContent(/Cut 0\.05 in/);
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/section-hollow-${label}.png` });

    // The card of a batch comes to the same place, and the way to end the cut must stay.
    // All tests here share one viewer, and with it an earlier test's spy.
    const cutAgain = vi.spyOn(app.shown.viewer!, "setSection").mockClear();
    await act(() =>
      app.cad.set({
        draft: draftOf(CHANGES, revision + 2),
        batch: batchOf({ _tag: "ready-to-merge", problems: [] }),
      }),
    );
    await expect.element(button("With changes")).toHaveAttribute("aria-pressed", "true");
    await expect.element(button("Section")).toHaveAttribute("aria-pressed", "true");
    await vi.waitFor(() => expect(app.shown.viewer).not.toBeNull(), SLOW);
    await expect.element(bar).toMatchTextContent(/Cut 0\.05 in/);
    await vi.waitFor(() => expect(cutAgain).toHaveBeenCalled(), SLOW);
    // Without it, Escape would go to the chat and stop the agent.
    await expect.element(page.getByRole("slider", { name: "Position of the cut" })).toHaveFocus();
    expect(cutAgain.mock.calls).not.toContainEqual([null]);
    // Nothing at the bottom covers them, also not the batch's card.
    for (const name of ["Cut across X", "Cut across Y", "Cut across Z", "Turn around"])
      await vi.waitFor(() => expect(isOnTop(button(name)), name).toBe(true));
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/section-batch-${label}.png` });
    // Another batch, whose model is on its way. Until then drags go to the model, not to a hidden arrow.
    const slider = page.getByRole("slider", { name: "Position of the cut" }).element();
    await act(() =>
      app.cad.set({
        batch: batchOf(
          { _tag: "ready-to-merge", problems: [] },
          { batchId: CadBatchId.make(SLOW_MODEL) },
        ),
      }),
    );
    await vi.waitFor(() => expect(app.shown.viewer).toBeNull(), SLOW);
    await vi.waitFor(() => expect(getComputedStyle(slider).pointerEvents).toBe("none"));
    await button("Close section").click();
    await expect.element(bar).not.toBeInTheDocument();
    expect(cutAgain).toHaveBeenLastCalledWith(null);
  },
);

it("fits the model by F, and leaves the letter to text, to menus and to the chat", async () => {
  await using app = await openBlock(760, 82);
  const setView = vi.spyOn(app.shown.viewer!, "setView").mockClear();
  const fits = () => setView.mock.calls.filter(([view]) => view === "fit").length;
  const chat = page.getByTestId("composer-editor");
  await app.lookFromTop();
  await app.clickModel();
  // The size of what was just picked has the focus, but nothing is typed in it yet.
  await expect.element(plateDepth, SLOW).toHaveFocus();
  const size = (plateDepth.element() as HTMLInputElement).value;
  await userEvent.keyboard("f");
  expect(fits()).toBe(1);
  await expect.element(plateDepth).toHaveValue(size);
  await userEvent.keyboard("3f");
  await expect.element(plateDepth).toHaveValue("3f");
  expect(fits()).toBe(1);
  // Gone with the pick, the field leaves the focus nowhere, where letters else go to the chat.
  await userEvent.keyboard("{Escape}{Escape}");
  await expect.element(plateDepth).not.toBeInTheDocument();
  await userEvent.keyboard("f");
  expect(fits()).toBe(2);
  await expect.element(chat).toHaveTextContent("");
  await userEvent.keyboard("{Control>}f{/Control}{Alt>}f{/Alt}{Escape}");
  expect(fits()).toBe(2);

  // The menu shows the key. Open, it takes letters itself.
  await button("Views").click();
  const fit = page.getByRole("menuitem", { name: /^Fit to panel/ });
  await expect.element(fit).toMatchTextContent(/F$/);
  // It can be on screen a moment before it has the keyboard.
  const menu = page.getByRole("menu");
  await expect.poll(() => menu.element().contains(document.activeElement)).toBe(true);
  await userEvent.keyboard("f");
  await expect.element(fit).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await chat.click();
  await userEvent.keyboard("f");
  await expect.element(chat).toHaveTextContent("f");
  expect(fits()).toBe(2);
});

it("leaves the toolbar, zooming, circling and Escape alone while the model is cut", async () => {
  await using app = await openBlock(760, 81);
  const viewer = app.shown.viewer!;
  const bar = page.getByRole("group", { name: "Section" });
  const arrow = page.getByRole("slider", { name: "Position of the cut" });
  const lookFrom = async (camera: Parameters<CadViewer["show"]>[1]) => {
    await act(() => viewer.show("synced", camera));
    await vi.waitFor(async () => expect(await viewer.capture()).not.toBeNull(), SLOW);
  };
  const front = {
    target: [0, 0, 0],
    azimuth: -Math.PI / 2,
    elevation: 0.3,
    distance: 0.4,
  } as const;
  await lookFrom(front);
  await button("Section").click();
  await expect.element(bar).toMatchTextContent(/Cut 0 in/);

  const box = arrow.element().getBoundingClientRect();
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const wheel = { clientX: at.x, clientY: at.y, deltaY: 200, bubbles: true, cancelable: true };
  const scroll = new WheelEvent("wheel", wheel);
  arrow.element().dispatchEvent(scroll);
  expect(scroll.defaultPrevented).toBe(true);
  await vi.waitFor(() => expect(viewer.camera()!.distance).toBeGreaterThan(0.42), SLOW);

  // The middle of the model is far below the panel, and the arrow waits above the section controls.
  await lookFrom({ ...front, target: [0, 0, 0.3] });
  for (const name of ["Section", "Views", "Add hole", "Extrude a face", "Turn around"])
    expect(isOnTop(button(name)), name).toBe(true);
  expect(isOnTop(arrow)).toBe(true);

  await lookFrom(front);
  await button("Circle an area to ask about").click();
  const prompt = page.getByText("Draw around part of the model.");
  await expect.element(prompt).toBeVisible();
  expect(prompt.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(
    bar.element().getBoundingClientRect().bottom,
  );
  // From the middle of the arrow, which must not take it for a drag.
  await drawAround(at, { x: at.x + 40, y: at.y + 40 });
  await expect.element(page.getByRole("textbox", { name: "Request" }), SLOW).toBeVisible();
  await expect.element(bar).toMatchTextContent(/Cut 0 in/);

  // One Escape for each thing that is open, and only then one for the rest of the app. The request
  // keeps its own to itself.
  const used: Array<boolean> = [];
  const listen = (event: KeyboardEvent) => used.push(event.defaultPrevented);
  window.addEventListener("keydown", listen);
  using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", listen) };
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("textbox", { name: "Request" })).not.toBeInTheDocument();
  await expect.element(bar).toBeVisible();
  await button("Measure").click();
  await userEvent.keyboard("{Escape}");
  await expect.element(button("Measure")).toHaveAttribute("aria-pressed", "false");
  await expect.element(bar).toBeVisible();
  await arrow.element().focus();
  await userEvent.keyboard("{Escape}");
  await expect.element(bar).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  expect(used).toEqual([true, true, false]);
});

it.each([
  [
    "another window has by now",
    111,
    (canvas: HTMLElement) => {
      document.createElement("div").append(canvas);
    },
  ],
  [
    "was just hidden for another thread",
    121,
    (canvas: HTMLElement) => {
      canvas.style.visibility = "hidden";
    },
  ],
] as const)("does not make a model whole in a viewer that %s", async (_, revision, leave) => {
  await using app = await openBlock(760, revision);
  const viewer = app.shown.viewer!;
  const drawn = vi.spyOn(viewer, "setSection").mockClear();
  await button("Section").click();
  await vi.waitFor(() => expect(drawn).toHaveBeenCalled());
  const here = viewer.canvas.parentElement!;
  leave(viewer.canvas);
  await button("Close section").click();
  await expect.element(button("Section")).toHaveAttribute("aria-pressed", "false");
  expect(drawn).not.toHaveBeenCalledWith(null);
  here.prepend(viewer.canvas);
  viewer.canvas.style.visibility = "";
});

it("comes back to the view the user had while the model was cut", async () => {
  await using app = await openBlock(760, 91);
  app.shown.viewer!.setView("isometric");
  await vi.waitFor(async () => expect(await app.shown.viewer!.capture()).not.toBeNull(), SLOW);
  await button("Section").click();
  await app.lookFromTop();
  await app.close();
  await expect.element(button("Section")).not.toBeInTheDocument();
  await app.reopen();
  await expect.element(button("Section"), SLOW).toBeEnabled();
  await expect.element(button("Section")).toHaveAttribute("aria-pressed", "false");
  await vi.waitFor(
    () => expect(app.shown.viewer?.camera()?.elevation).toBeCloseTo(Math.PI / 2, 3),
    SLOW,
  );
});
