import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type CadBatchState,
  CAD_WS_METHODS,
  type CadLocalResult,
  type CadModelSource,
  type CadReadModelInput,
  CadRequestError,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  batchOf,
  type CadWorld,
  CHANGES,
  draftOf,
  installFakeCad,
  MOVED,
  problem,
  rebuiltHere,
  SYNCED,
} from "../../../test/fakeCad";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { installFakeSocket } from "../../../test/fakeSocket";
import { act, render } from "../../../test/render";
import blockUrl from "../store/fixtures/block.cadm?url";

// Failures these guard against: this computer's shape passes for Onshape's, or an older one for the
// draft as it is; something is missing from a shape and nothing says so; a picture is of another
// shape than its name; a shape cannot be reached, or the panel leaves the one the user chose; an
// agent's edit takes the model away under an open tool; the row costs a server without it anything.

// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- CI draws the real viewer in software, where opening it took over 15 s, all of it drawing and not a hidden wait.
vi.setConfig({ testTimeout: 60_000 });

/** The viewer draws in software here, which can take seconds. */
const SLOW = { timeout: 20_000 };

const COLORS = {
  synced: [230, 20, 20, 255],
  local: [20, 200, 20, 255],
  batch: [20, 40, 230, 255],
} satisfies Record<CadModelSource["_tag"], ReadonlyArray<number>>;

const thread = threadWithHistory("thread-shapes", 1);
const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
/** The app keeps what a server once said about a thread, so this one is only for a server without the row. */
const plainThread = threadWithHistory("thread-without-shapes", 1);
/** Its model never arrives. */
const stuckThread = threadWithHistory("thread-stuck", 1);
installFakeSocket();

/** A block in one color, with the feature "Plate" named as the maker of every face. */
async function blockIn(color: ReadonlyArray<number>) {
  const file = await (await fetch(blockUrl)).arrayBuffer();
  const start = 8 + new DataView(file).getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(file.slice(8, start)));
  for (const part of header.parts) {
    part.color = color;
    part.faceFeatureIds = part.faceIds.map(() => ["plate"]);
  }
  const text = JSON.stringify(header);
  const json = new TextEncoder().encode(text.padEnd(Math.ceil(text.length / 4) * 4));
  const lead = file.slice(0, 8);
  new DataView(lead).setUint32(4, json.byteLength, true);
  return new Blob([lead, json, file.slice(start)]);
}

/** Which shape's color a canvas has in its middle, null when it is empty there. */
function colorIn(canvas: HTMLCanvasElement | null | undefined) {
  if (!canvas) return null;
  const pixel = new OffscreenCanvas(1, 1).getContext("2d")!;
  pixel.drawImage(canvas, canvas.width / 2, canvas.height / 2, 1, 1, 0, 0, 1, 1);
  const [red, green, blue] = pixel.getImageData(0, 0, 1, 1).data;
  const strongest = Math.max(red!, green!, blue!);
  if (strongest < 60) return null;
  return strongest === red ? "synced" : strongest === green ? "local" : "batch";
}

interface Opening {
  readonly width: number;
  readonly theme: "dark" | "light";
  readonly on: typeof thread;
}

async function openPanel(
  world: Partial<CadWorld>,
  { width = 760, theme = "dark", on = thread }: Partial<Opening> = {},
) {
  const ref = scopeThreadRef(ENVIRONMENT_ID, on.id);
  const stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment(on === thread ? [thread, stuckThread] : [on]));
  const cad = stack.use(installFakeCad(world));
  const files = new Map<string, { readonly relativeUrl: string; readonly byteLength: number }>();
  for (const [name, color] of Object.entries(COLORS)) {
    const block = await blockIn(color);
    const relativeUrl = URL.createObjectURL(block);
    stack.defer(() => URL.revokeObjectURL(relativeUrl));
    files.set(name, { relativeUrl, byteLength: block.size });
  }
  const asked: Array<CadModelSource> = [];
  /** Draft revisions whose rebuild was replaced before the panel could read it. */
  const replaced = new Set<number>();
  stack.use(
    answerRpc(CAD_WS_METHODS.readModel, ({ source, threadId }: CadReadModelInput) => {
      asked.push(source);
      if (threadId === stuckThread.id) return Effect.never;
      if (source._tag === "local" && replaced.has(source.draftRevision)) {
        return Effect.fail(new CadRequestError({ reason: "no-model" }));
      }
      return Effect.succeed({
        ...files.get(source._tag)!,
        modelId: source._tag === "local" ? `local-${source.draftRevision}` : source._tag,
        source,
        ...(source._tag === "local" ? {} : { microversionId: SYNCED }),
      });
    }),
  );
  localStorage.setItem(`t3code:preview-panel-width:${scopedThreadKey(ref)}`, String(width));
  localStorage.setItem("t3code:theme-appearance-mode", theme);
  localStorage.removeItem("t3code:cad-shapes-folded");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1500, 700);
  useRightPanelStore.getState().open(ref, "cad");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${on.id}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  const panel = page.getByRole("region", { name: /^CAD/ });
  await expect.element(panel).toBeVisible();
  return {
    cad,
    asked,
    replaced,
    panel,
    /** The color of the model on screen, once it can be turned. */
    model: () =>
      colorIn(
        [...panel.element().querySelectorAll<HTMLCanvasElement>("canvas:not([aria-hidden])")]
          .filter((canvas) => getComputedStyle(canvas).visibility !== "hidden")
          .at(-1),
      ),
    clickModel: () =>
      page
        .elementLocator(panel.element().querySelector("canvas:not([aria-hidden])")!)
        .click({ position: { x: width / 2, y: 260 } }),
    goTo: (next: typeof thread) => {
      useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, next.id), "cad");
      return act(() => router.navigate({ href: `/${ENVIRONMENT_ID}/${next.id}` }));
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

const button = (name: string | RegExp) => page.getByRole("button", { name });
const row = page.getByRole("group", { name: "Shapes" });
const main = row.getByRole("button", { name: "Main, from Onshape" });
const now = row.getByRole("button", { name: /^Now, from this computer/ });
const branch = row.getByRole("button", { name: "Branch, from Onshape" });
const label = page.getByRole("status").filter({ hasText: /^(On this computer|From Onshape)/ });
const pictureOf = (tile: typeof main) => colorIn(tile.element().querySelector("canvas"));

const draft = draftOf(CHANGES, 3);
const rebuilt = (result: CadLocalResult | null, rebuilding: number | null = null) => ({
  rebuild: { rebuilding, result },
});
const ready = batchOf({ _tag: "ready-to-merge", problems: [] });

it.each([
  ["narrow", 380, "dark"],
  ["wide", 760, "dark"],
  ["narrow", 380, "light"],
  ["wide", 760, "light"],
] as const)(
  "shows main, now and the branch as pictures of what each one is, %s, %i px, %s",
  async (size, width, theme) => {
    await using app = await openPanel(
      { draft: draftOf([], 2), ...rebuilt(rebuiltHere(2)) },
      { width, theme },
    );
    const shoot = async (name: string) => {
      await expect.element(page.getByText(/^Loading the model/), SLOW).not.toBeInTheDocument();
      const path = `__screenshots__/cad-panel/shapes-${name}-${size}-${theme}.png`;
      await app.panel.screenshot({ path });
    };
    await expect.poll(app.model, SLOW).toBe("synced");
    // One shape and nothing to compare it with, so the model has the whole panel.
    await expect.element(row).not.toBeInTheDocument();

    await act(() => app.cad.set({ draft, ...rebuilt(rebuiltHere(3)) }));
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(label).toHaveTextContent("On this computerNot checked by Onshape");
    await expect.element(now).toHaveAttribute("aria-pressed", "true");
    await expect.element(row).toMatchTextContent(/Not sent/);
    await expect.poll(() => [pictureOf(main), pictureOf(now)], SLOW).toEqual(["synced", "local"]);
    await shoot("now");

    await act(() => app.cad.set(rebuilt(rebuiltHere(3, "bolts"))));
    await expect.element(label).toMatchTextContent(/3 features not shown/);
    await expect
      .element(page.getByText(/^This computer cannot build a tapped hole yet\./))
      .toMatchTextContent(/not shown: Hole 4\. Onshape may still build what is missing here\.$/);
    await shoot("stopped");

    await act(() => app.cad.set({ batch: ready }));
    await expect.poll(app.model, SLOW).toBe("batch");
    await expect.element(label).toHaveTextContent("From OnshapeOn the temporary branch");
    // Onshape built all of it, so what this computer cannot show is no news here.
    await expect.element(page.getByText(/^This computer cannot build/)).not.toBeInTheDocument();
    await expect
      .poll(() => [pictureOf(main), pictureOf(now), pictureOf(branch)], SLOW)
      .toEqual(["synced", "local", "batch"]);
    await shoot("branch");

    await main.click();
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(label).toHaveTextContent("From OnshapeWithout your changes");
    await now.click();
    await expect.poll(app.model, SLOW).toBe("local");
    expect(app.panel.element().scrollWidth).toBeLessThanOrEqual(app.panel.element().clientWidth);
    // Looking at shapes asks Onshape for nothing.
    expect(app.cad.calls).toEqual([]);
  },
);

/** What the user reads when a picture alone would mislead. */
const NEWS: ReadonlyArray<{
  readonly name: string;
  readonly result: CadLocalResult | null;
  readonly says: string;
  readonly labelled: string;
  readonly hasNow: boolean;
}> = [
  {
    name: "building",
    result: null,
    says: "Building the shape with your changes",
    labelled: "From OnshapeWithout your changes",
    hasNow: false,
  },
  {
    name: "older",
    result: rebuiltHere(2),
    says: "Not sent",
    labelled: "On this computerWithout your latest changes",
    hasNow: true,
  },
  {
    name: "older-and-stopped",
    result: rebuiltHere(2, "bolts"),
    says: "3 features cannot be shown here",
    labelled: "On this computerWithout your latest changes3 features not shown",
    hasNow: true,
  },
  {
    name: "older-without-shape",
    result: rebuiltHere(2, null, { hasModel: false }),
    says: "Building the shape with your changes",
    labelled: "From OnshapeWithout your changes",
    hasNow: false,
  },
  {
    name: "nothing-solid",
    result: rebuiltHere(3, null, { hasModel: false }),
    says: "Your draft has no solid part, so there is no shape with your changes.",
    labelled: "From OnshapeWithout your changes",
    hasNow: false,
  },
  {
    name: "not-trusted",
    result: rebuiltHere(3, "outline", {
      hasModel: false,
      stop: {
        featureId: null,
        reason: "differs-from-onshape",
        message: "This part does not come out here as Onshape has it.",
      },
    }),
    says: "This part does not come out here as Onshape has it. Onshape may still build what is missing here.",
    labelled: "From OnshapeWithout your changes",
    hasNow: false,
  },
];

it("says what this computer cannot show, and why", async () => {
  await using app = await openPanel({ draft, ...rebuilt(null, 3) });
  for (const { name, result, says, labelled, hasNow } of NEWS) {
    await act(() => app.cad.set(rebuilt(result, 3)));
    await expect.element(app.panel.getByText(says).first()).toBeVisible();
    await expect.element(label, SLOW).toHaveTextContent(labelled);
    if (hasNow) await expect.element(now).toBeEnabled();
    else await expect.element(now).toBeDisabled();
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/shapes-${name}.png` });
  }
});

const merge = { mergedInto: SYNCED, microversionId: MOVED, unchecked: false };

it("says how far the changes are on their way to the branch", async () => {
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(3)) });
  const problems = [problem()];
  for (const [state, says] of [
    [{ _tag: "applying", appliedOperations: 1 }, "Sending"],
    [{ _tag: "checking" }, "Checking"],
    [{ _tag: "failed", failure: { _tag: "rebuild-failed", problems } }, "Failed"],
    [{ _tag: "interrupted", during: "applying" }, "Stopped"],
    [{ _tag: "merged", ...merge }, "Merged"],
    [{ _tag: "discarded", mayBeInMain: true }, "Not known"],
    [{ _tag: "discarded", mayBeInMain: false }, "Not sent"],
  ] satisfies ReadonlyArray<readonly [CadBatchState, string]>) {
    await act(() => app.cad.set({ batch: batchOf(state) }));
    await expect.element(row.getByText(says, { exact: true })).toBeVisible();
    await expect.element(now).toHaveAttribute("aria-pressed", "true");
  }
  // Once the local copy has the merge, newer changes are what the row is about.
  await act(() =>
    app.cad.set({
      draft: draftOf(CHANGES, 4, MOVED),
      batch: batchOf({ _tag: "merged", ...merge }),
      ...rebuilt(rebuiltHere(4)),
    }),
  );
  await expect.element(row.getByText("Not sent", { exact: true })).toBeVisible();
});

it("stays on the shape the user chose until Onshape has a new one", async () => {
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(3)) });
  await main.click();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4), ...rebuilt(rebuiltHere(4)) }));
  await expect.element(main).toHaveAttribute("aria-pressed", "true");

  await act(() => app.cad.set({ batch: ready }));
  await expect.element(branch).toHaveAttribute("aria-pressed", "true");
  await now.click();
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  await act(() => app.cad.set({ batch: { ...ready, checkedBranch: MOVED } }));
  await expect.element(branch).toHaveAttribute("aria-pressed", "true");
  // Discarding the branch is no reason to show another shape.
  await main.click();
  await act(() => app.cad.set({ batch: null }));
  await expect.element(row).toMatchTextContent(/Not sent/);
  await expect.element(main).toHaveAttribute("aria-pressed", "true");
});

it("shows a picture faint, and says so, while newer changes are being built", async () => {
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(3)) });
  await expect.poll(() => pictureOf(now), SLOW).toBe("local");
  await main.click();
  const older = row.getByRole("button", { name: /Without your latest changes/ });
  await expect.element(older).not.toBeInTheDocument();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4), ...rebuilt(rebuiltHere(3), 4) }));
  await expect.element(older).toBeVisible();
  const picture = older.element().querySelector("canvas")!;
  expect(Number(getComputedStyle(picture).opacity)).toBeLessThan(0.5);
  await act(() => app.cad.set(rebuilt(rebuiltHere(4))));
  await expect.element(older).not.toBeInTheDocument();
});

it("never shows one thread's picture in another's row", async () => {
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(3)) });
  await expect.poll(() => pictureOf(now), SLOW).toBe("local");
  await app.goTo(stuckThread);
  await expect.element(page.getByText(/^Answer 0 for thread-stuck/)).toBeVisible();
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  expect(pictureOf(now)).toBeNull();
  await app.goTo(thread);
  await expect.poll(() => pictureOf(now), SLOW).toBe("local");
});

it("keeps what the user is typing or measuring when a new shape is ready", async () => {
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(3)) });
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await app.clickModel();
  const depth = page.getByRole("textbox", { name: "Plate Depth" });
  await expect.element(depth, SLOW).toBeVisible();
  await userEvent.click(depth);
  await userEvent.keyboard("{Control>}a{/Control}0.3");
  const older = /Without your latest changes/;
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4), ...rebuilt(rebuiltHere(4)) }));
  await expect.element(label).toMatchTextContent(older);
  await expect.element(depth).toHaveValue("0.3");
  await expect.element(depth).toHaveFocus();
  // Faint, because this is not the newest shape.
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  expect(now.element().querySelector("canvas")?.hasAttribute("data-older")).toBe(true);
  await userEvent.keyboard("{Escape}");
  await expect.element(label, SLOW).not.toMatchTextContent(older);

  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await button("Measure").click();
  await app.clickModel();
  const measured = page.getByRole("status").filter({ hasText: "Area" });
  await expect.element(measured, SLOW).toBeInTheDocument();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 5), ...rebuilt(rebuiltHere(5)) }));
  await expect.element(label).toMatchTextContent(older);
  await expect.element(measured).toBeInTheDocument();
  // Not even for a rebuild that has no shape, or while a branch waits to be merged.
  await act(() =>
    app.cad.set({
      draft: draftOf(CHANGES, 6),
      ...rebuilt(rebuiltHere(6, null, { hasModel: false })),
    }),
  );
  await expect.element(label).toMatchTextContent(/^On this computer/);
  await expect.element(measured).toBeInTheDocument();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 7), ...rebuilt(rebuiltHere(7)) }));
  await button("Measure").click();
  await expect.element(label, SLOW).not.toMatchTextContent(older);

  await act(() => app.cad.set({ batch: ready }));
  await expect.element(branch).toHaveAttribute("aria-pressed", "true");
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(page.getByText(/^Loading the model/), SLOW).not.toBeInTheDocument();
  await app.clickModel();
  await expect.element(depth, SLOW).toBeVisible();
  await userEvent.click(depth);
  await userEvent.keyboard("{Control>}a{/Control}0.4");
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 8), ...rebuilt(rebuiltHere(8)) }));
  await expect.element(label).toMatchTextContent(older);
  await expect.element(depth).toHaveValue("0.4");
  // A branch with a new check is what the user waits for, and still comes first.
  await act(() => app.cad.set({ batch: { ...ready, checkedBranch: MOVED } }));
  await expect.element(branch).toHaveAttribute("aria-pressed", "true");
});

it("goes on to the next shape when one could not be read while measuring", async () => {
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(4)) });
  app.replaced.add(4);
  await main.click();
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await button("Measure").click();
  await now.click();
  await expect.element(page.getByText("There is no model to show yet."), SLOW).toBeVisible();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 5), ...rebuilt(rebuiltHere(5)) }));
  await expect.poll(app.model, SLOW).toBe("local");
});

it("keeps the model under an open tool when an agent edits the draft", async () => {
  await using app = await openPanel({ draft: draftOf([], 2), ...rebuilt(rebuiltHere(2)) });
  await expect.poll(app.model, SLOW).toBe("synced");
  await button("Add hole").click();
  await act(() => app.cad.set({ draft, ...rebuilt(rebuiltHere(3)) }));
  await expect.element(main).toHaveAttribute("aria-pressed", "true");
  await expect.element(button("Add hole")).toHaveAttribute("aria-pressed", "true");
  // Choosing the shape with the change puts the tool away.
  await now.click();
  await expect.element(button("Add hole")).toHaveAttribute("aria-pressed", "false");
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  await expect.poll(app.model, SLOW).toBe("local");

  // Forced, because a click otherwise waits until the button is no longer off.
  await button("Add hole").click({ force: true });
  await expect.element(page.getByRole("alert")).toMatchTextContent(/needs a shape from Onshape/);
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/shapes-tool-refused.png" });
  await expect.element(button("Add hole")).toHaveAttribute("aria-pressed", "false");
});

it("folds away, stays folded, and still says when something is missing", async () => {
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(3, "bolts")) });
  const fold = button(/^(Hide|Show) shapes$/);
  fold.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(row).not.toBeInTheDocument();
  await expect.element(fold).toHaveFocus();
  await expect.element(page.getByText("3 features cannot be shown here")).toBeVisible();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/shapes-folded.png" });
  await act(() => useRightPanelStore.getState().open(ref, "files"));
  await act(() => useRightPanelStore.getState().open(ref, "cad"));
  await button("Show shapes").click();
  await expect.element(row).toBeVisible();
});

it("changes nothing where the server cannot rebuild a draft itself", async () => {
  await using app = await openPanel({ draft, batch: ready }, { on: plainThread });
  await expect.element(button("With changes")).toHaveAttribute("aria-pressed", "true");
  await expect.element(row).not.toBeInTheDocument();
  await expect.element(label).not.toBeInTheDocument();
  await act(() => app.cad.set({ batch: null }));
  await expect.element(page.getByText("The model does not show your changes yet.")).toBeVisible();
  expect(app.asked.some(({ _tag }) => _tag === "local")).toBe(false);
});
