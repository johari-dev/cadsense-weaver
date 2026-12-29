import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type CadBatchState,
  CadBatchId,
  CAD_WS_METHODS,
  type CadLocalResult,
  CadMilestoneId,
  type CadModelSource,
  type CadPartLook,
  type CadReadModelInput,
  CadRequestError,
  OnshapeElementId,
  OnshapeFeatureId,
  MessageId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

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
  feature,
  installFakeCad,
  milestoneOf,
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
import { drawAround } from "../../../test/drawAround";
import { act, fakeTimers, render } from "../../../test/render";
import { applyOperations } from "../edit/cadFeatures";
import blockUrl from "../store/fixtures/block.cadm?url";
import type { CadViewer } from "../viewer/cadViewerTypes";
import { type CadModelSlotProps, cadPanelSlots } from "./slots";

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
  milestone: [200, 200, 20, 255],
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
  // Yellow. The others have one strong color each.
  if (Math.min(red!, green!) > strongest * 0.85) return "milestone";
  return strongest === red ? "synced" : strongest === green ? "local" : "batch";
}

interface Opening {
  readonly width: number;
  readonly theme: "dark" | "light";
  readonly on: typeof thread;
  readonly keybindings?: ResolvedKeybindingsConfig;
}

async function openPanel(
  world: Partial<CadWorld>,
  { width = 760, theme = "dark", on = thread, keybindings }: Partial<Opening> = {},
) {
  const ref = scopeThreadRef(ENVIRONMENT_ID, on.id);
  const stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment(
      on === thread ? [thread, stuckThread] : [on],
      keybindings && { keybindings },
    ),
  );
  const cad = stack.use(installFakeCad(world));
  const files = new Map<string, { readonly relativeUrl: string; readonly byteLength: number }>();
  for (const [name, color] of Object.entries(COLORS)) {
    const block = await blockIn(color);
    const relativeUrl = URL.createObjectURL(block);
    stack.defer(() => URL.revokeObjectURL(relativeUrl));
    files.set(name, { relativeUrl, byteLength: block.size });
  }
  const asked: Array<CadModelSource> = [];
  /** While it is set, the server does not say what these shapes are, by default Onshape's. */
  const waiting: { for: Promise<void> | null; of: ReadonlyArray<CadModelSource["_tag"]> } = {
    for: null,
    of: ["synced"],
  };
  /** While it is off, the server has no shape from Onshape, as after an import that failed. */
  const synced = { isThere: true };
  /** Shapes on this computer that another rebuild has replaced. */
  const replaced = new Set<string>();
  const inaccessible = new Set<string>();
  stack.use(
    answerRpc(CAD_WS_METHODS.readModel, ({ source, threadId }: CadReadModelInput) => {
      asked.push(source);
      if (threadId === stuckThread.id) return Effect.never;
      if (source._tag === "batch" && inaccessible.has(source.batchId)) {
        return Effect.fail(new CadRequestError({ reason: "no-access" }));
      }
      if (
        ("modelId" in source && replaced.has(source.modelId)) ||
        (source._tag === "batch" && replaced.has(source.batchId))
      ) {
        return Effect.fail(new CadRequestError({ reason: "no-model" }));
      }
      // Onshape has none of a part it has never seen.
      if (source._tag === "synced" && (!synced.isThere || source.base === null)) {
        return Effect.fail(new CadRequestError({ reason: "no-model" }));
      }
      // As the server does, it keeps the shape of the last milestone that was rebuilt.
      if (source._tag === "milestone" && cad.milestonesBuilding.at(-1) !== source.milestoneId) {
        return Effect.fail(new CadRequestError({ reason: "no-model" }));
      }
      const file = files.get(source._tag)!;
      const answer =
        "modelId" in source
          ? { ...file, modelId: `${source._tag} ${source.modelId}`, source }
          : { ...file, modelId: source._tag, source, microversionId: SYNCED };
      const until = waiting.of.includes(source._tag) ? waiting.for : null;
      return until === null
        ? Effect.succeed(answer)
        : Effect.as(
            Effect.promise(() => until),
            answer,
          );
    }),
  );
  localStorage.setItem(
    `t3code:preview-panel-width:${scopedThreadKey(ref)}`,
    JSON.stringify({ width }),
  );
  localStorage.setItem("t3code:theme-appearance-mode", theme);
  localStorage.removeItem("t3code:cad-shapes-folded");
  localStorage.removeItem(`t3code:cad-incomplete-milestones:${scopedThreadKey(ref)}`);
  localStorage.removeItem(`t3code:cad-dismissed-batch:${scopedThreadKey(ref)}`);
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
    inaccessible,
    waiting,
    synced,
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
const label = page
  .getByRole("status")
  .filter({ hasText: /^(Local only|Onshape Main|Onshape · Temporary branch)/ });
/** The preview is mounted only in the tooltip of the version under the pointer. */
const previewOf = async (version: typeof main) => {
  await version.hover();
  return vi.waitFor(() => {
    const popup = version.element().getAttribute("aria-describedby");
    const canvas = popup && document.getElementById(popup)?.querySelector("canvas");
    if (!canvas) throw new Error("Waiting for the version tooltip");
    return canvas;
  }, SLOW);
};
const expectPicture = async (version: typeof main, color: keyof typeof COLORS) => {
  const canvas = await previewOf(version);
  await expect.poll(() => colorIn(canvas), SLOW).toBe(color);
  await expect.element(canvas).toBeVisible();
  return canvas;
};

const expectNoPicture = async (version: typeof main) => {
  const canvas = await previewOf(version);
  await expect.element(canvas).toHaveAttribute("data-preview", "empty");
  expect(canvas.hidden).toBe(true);
  expect(colorIn(canvas)).toBeNull();
};
const closePreview = async (version: typeof main) => {
  await userEvent.unhover(version);
  // A closing tooltip loses its role while its picture is still fading out.
  await expect.poll(() => document.querySelector('[data-slot="tooltip-popup"]'), SLOW).toBeNull();
};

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
  "shows saved pictures in the tooltips of main, now and the branch, %s, %i px, %s",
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
    await expect.element(label).toHaveTextContent("Local only");
    await expect
      .element(label.getByRole("img", { name: "Local only. Not checked by Onshape" }))
      .toBeVisible();
    const canvas = app.panel.element().querySelector("canvas:not([aria-hidden])")!;
    expect(row.element().getBoundingClientRect().bottom).toBeLessThan(
      canvas.getBoundingClientRect().bottom,
    );
    const features = button("5 features");
    const changes = button("3 changes");
    await expect.element(features).toHaveTextContent("5");
    await expect.element(changes).toHaveTextContent("3");
    for (const control of [features, changes, button(/^Send to Onshape/)]) {
      await expect.element(control).toBeInViewport({ ratio: 1 });
      expect(control.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
        app.panel.element().querySelector("canvas:not([aria-hidden])")!.getBoundingClientRect()
          .top + 1,
      );
    }
    await expect.element(now).toHaveAttribute("aria-pressed", "true");
    await expect.element(row).toMatchTextContent(/Not sent/);
    expect(row.element().querySelector("canvas")).toBeNull();
    await expectPicture(main, "synced");
    await expectPicture(now, "local");
    await closePreview(now);
    await shoot("now");

    await act(() => app.cad.set(rebuilt(rebuiltHere(3, "bolts"))));
    await expect.element(label).toMatchTextContent(/3 features not shown/);
    await expect.element(app.panel).toMatchTextContent(/Weaver cannot build “Bolt holes” on this/);
    await expect.element(app.panel).not.toMatchTextContent(/ParameterReference/);
    await expect
      .element(page.getByText(/^Weaver cannot build “Bolt holes” on this computer yet\./))
      .toMatchTextContent(/not shown: Hole 4\. Onshape may still build what is missing here\.$/);
    await shoot("stopped");

    await act(() => app.cad.set({ batch: ready }));
    await expect.poll(app.model, SLOW).toBe("batch");
    await expect.element(label).toHaveTextContent("Onshape · Temporary branch");
    // Onshape built all of it, so what this computer cannot show is no news here.
    await expect.element(page.getByText(/^Weaver cannot build/)).not.toBeInTheDocument();
    await expectPicture(main, "synced");
    await expectPicture(now, "local");
    await expectPicture(branch, "batch");
    await shoot("preview");
    await closePreview(branch);
    await shoot("branch");

    await main.click();
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(label).toHaveTextContent("Onshape Main");
    await now.click();
    await expect.poll(app.model, SLOW).toBe("local");
    expect(app.panel.element().scrollWidth).toBeLessThanOrEqual(app.panel.element().clientWidth);
    // Looking at shapes asks Onshape for nothing.
    expect(app.cad.calls).toEqual([]);
  },
);

/** A rebuild whose shape cannot be shown, because the part itself comes out differently here. */
const untrusted = (revision: number) =>
  rebuiltHere(revision, "outline", {
    modelId: null,
    stop: {
      featureId: null,
      reason: "differs-from-onshape",
      message: "This part does not come out here as Onshape has it.",
    },
  });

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
    says: "Not sent",
    labelled: "Onshape Main",
    hasNow: false,
  },
  {
    name: "older",
    result: rebuiltHere(2),
    says: "Not sent",
    labelled: "Local only",
    hasNow: true,
  },
  {
    name: "older-and-stopped",
    result: rebuiltHere(2, "bolts"),
    says: "Not sent",
    labelled: "Local only3 features not shown",
    hasNow: true,
  },
  {
    name: "failed-in-onshape-too",
    result: rebuiltHere(3, null, {
      features: rebuiltHere(3).features.map((feature, index) =>
        index === 1 ? { ...feature, status: "ERROR" } : feature,
      ),
    }),
    says: "Not sent",
    labelled: "Local only1 feature not shown",
    hasNow: true,
  },
  {
    name: "older-without-shape",
    result: rebuiltHere(2, null, { modelId: null }),
    says: "Not sent",
    labelled: "Onshape Main",
    hasNow: false,
  },
  {
    name: "no-way-to-build-nor-trusted",
    result: rebuiltHere(3, "bolts", {
      modelId: null,
      stop: {
        ...rebuiltHere(3, "bolts").stop!,
        noShapeWhy: "This computer does not rebuild the original part as Onshape does.",
      },
    }),
    says: "Weaver cannot build “Bolt holes” on this computer yet. This computer does not rebuild the original part as Onshape does. So you see the part as it is in Onshape, without your changes. Onshape may still build what is missing here.",
    labelled: "Onshape Main",
    hasNow: false,
  },
  {
    name: "nothing-solid",
    result: rebuiltHere(3, null, { modelId: null }),
    says: "Your draft has no solid part, so there is no shape with your changes.",
    labelled: "Onshape Main",
    hasNow: false,
  },
  {
    name: "not-trusted",
    result: untrusted(3),
    says: "This part does not come out here as Onshape has it. So you see the part as it is in Onshape, without your changes. Onshape may still build what is missing here.",
    labelled: "Onshape Main",
    hasNow: false,
  },
];

it("says what this computer cannot show, and why", async () => {
  await using app = await openPanel({ draft, ...rebuilt(null, 3) });
  for (const { name, result, says, labelled, hasNow } of NEWS) {
    const finished = result?.draftRevision === draft.revision;
    await act(() => app.cad.set(rebuilt(result, finished ? null : draft.revision)));
    if (!finished)
      await expect.element(app.panel).not.toMatchTextContent(/Exact shape|cannot be shown here/);
    await expect.element(app.panel.getByText(says).first()).toBeVisible();
    await expect.element(label, SLOW).toHaveTextContent(labelled);
    if (hasNow) await expect.element(now).toBeEnabled();
    else await expect.element(now).toBeDisabled();
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/shapes-${name}.png` });
  }
});

const merge = { mergedInto: SYNCED, microversionId: MOVED, unchecked: false };

/** Of a part that this computer cannot rebuild, whatever is changed. The draft stops there as well. */
const withoutPreview = (revision: number, fields: Partial<CadLocalResult> = {}) => {
  const stop = {
    ...rebuiltHere(revision, "outline").stop!,
    unbuildable: "Timing belt",
    noShapeWhy: "This computer could not rebuild the original part completely.",
  };
  return rebuiltHere(revision, "outline", { modelId: null, stop, originalStop: stop, ...fields });
};

it("keeps Main quiet from the size edit through the first local frame", async () => {
  const previous = withoutPreview(2);
  const preview = { _tag: "building", draftRevision: 3 } as const;
  const result = withoutPreview(3, {
    partly: {
      modelId: "rebuilt plate",
      level: "probable",
      features: [],
      made: [{ partId: "plate", name: "Plate" }],
      doubtful: [],
      leftOut: [],
    },
  });
  await using app = await openPanel({ draft: draftOf([], 2), ...rebuilt(previous) });
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  const notice = /No preview of changes|Weaver cannot build|Exact shape|Loading the model/i;
  const quiet = () => {
    expect(app.model()).toBe("synced");
    expect.soft(app.panel.element().textContent).not.toMatch(notice);
  };
  // The copy can lead the worker, which retains the original stop while Onshape starts.
  await act(() => app.cad.set({ draft: sizeDraft(3, "60 mm") }));
  await expect.element(now).toBeDisabled();
  quiet();
  await act(() => app.cad.set(rebuilt(previous, 3)));
  quiet();
  await act(() => app.cad.set({ rebuild: { rebuilding: 3, result: previous, preview } }));
  quiet();
  const read = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => read.resolve() };
  app.waiting.of = ["local"];
  app.waiting.for = read.promise;
  {
    using _timers = fakeTimers();
    await act(() => app.cad.set({ rebuild: { rebuilding: null, result, preview } }));
    await expect.poll(() => app.asked.at(-1)?._tag, SLOW).toBe("local");
    await act(() => vi.advanceTimersByTime(1000));
    quiet();
  }
  read.resolve();
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(app.panel).not.toMatchTextContent(notice);
  await expect.element(label).toHaveTextContent("Local only");
  await act(() =>
    app.cad.set({
      rebuild: {
        rebuilding: null,
        result,
        preview: { _tag: "failed", draftRevision: 3, problems: [] },
      },
    }),
  );
  await expect.element(page.getByText("Onshape could not rebuild this change.")).toBeVisible();
});

it("keeps the part wait through a second local run of the same edit", async () => {
  const finished = { rebuilding: null, result: withoutPreview(3) };
  const preview = { _tag: "building", draftRevision: 3 } as const;
  await using app = await openPanel({ draft, rebuild: finished });
  await act(() => app.cad.set({ rebuild: { ...finished, preview } }));
  const waiting = page.getByText(/exact shape is coming/i);
  await expect.element(waiting).toBeVisible();
  const line = waiting.element();
  await act(() => app.cad.set({ rebuild: { rebuilding: 3, result: null, preview } }));
  expect.soft(waiting.query()).toBe(line);
  await act(() => app.cad.set({ rebuild: { ...finished, preview } }));
  expect(waiting.query()).toBe(line);
});

it("keeps the first drawing until the exact draft is ready, without offering a send result", async () => {
  const result = withoutPreview(3);
  const build = { rebuilding: null, result };
  const preview = { _tag: "building", draftRevision: 3, estimateSeconds: 40 } as const;
  await using app = await openPanel({ draft, rebuild: { ...build, preview } });
  await expect.poll(app.cad.previewSubscriptions, SLOW).toBe(1);
  await expect.element(page.getByText(/Exact shape in about/), SLOW).toBeVisible();
  await expect
    .element(page.getByText(/No preview of changes|Without your changes/))
    .not.toBeInTheDocument();
  await expect.poll(app.model, SLOW).toBe("synced");
  // The original file arrived and the local worker restarted on this revision.
  const exact = {
    _tag: "ready",
    draftRevision: 3,
    batchId: ready.batchId,
    modelId: "checked",
    featureIds: {},
  } as const;
  await act(() => app.cad.set({ rebuild: { rebuilding: 3, result: null, preview: exact } }));
  await expect.poll(app.model, SLOW).toBe("batch");
  await act(() => app.cad.set({ rebuild: { ...build, preview: exact } }));
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect
    .element(row.getByRole("button", { name: "Now, from Onshape" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(branch).not.toBeInTheDocument();
  await expect
    .element(page.getByText(/Exact shape in about|Not checked by Onshape/))
    .not.toBeInTheDocument();
  await expect.element(page.getByText("Not sent")).toBeVisible();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/exact-preview.png" });
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4) }));
  await expect.element(page.getByText("Without your latest changes").first()).toBeVisible();
  expect(app.model()).toBe("batch");
  await act(() =>
    app.cad.set({
      rebuild: {
        rebuilding: null,
        result: withoutPreview(4),
        preview: { ...preview, draftRevision: 4 },
      },
    }),
  );
  await expect.element(page.getByText(/Exact shape in about/)).toBeVisible();
  await expect.element(page.getByText("Without your latest changes").first()).toBeVisible();
  await expect
    .element(row.getByRole("button", { name: /Now, from Onshape.*Without your latest changes/ }))
    .toHaveAttribute("aria-pressed", "true");
  expect(app.model()).toBe("batch");
  await act(() => useRightPanelStore.getState().close(ref));
  await expect.poll(app.cad.previewSubscriptions, SLOW).toBe(0);
});

it("holds a measurement started on an exact picture while the original is rebuilding", async () => {
  const preview = {
    _tag: "ready",
    draftRevision: 3,
    batchId: ready.batchId,
    modelId: "checked",
    featureIds: {},
  } as const;
  await using app = await openPanel({ draft, rebuild: { rebuilding: 3, result: null, preview } });
  await expect.poll(app.model, SLOW).toBe("batch");
  await button("Measure").click();
  await app.clickModel();
  const measured = page.getByRole("status").filter({ hasText: /^(Area|Length)/ });
  await expect.element(measured, SLOW).toBeInTheDocument();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4), ...rebuilt(rebuiltHere(4)) }));
  await expect.element(page.getByText("Without your latest changes").first()).toBeVisible();
  expect(app.model()).toBe("batch");
  await expect.element(measured).toBeInTheDocument();
  await button("Measure").click();
  await expect.poll(app.model, SLOW).toBe("local");
});

it("keeps a measurement and labels the local drawing until the exact download finishes", async () => {
  const result = rebuiltHere(3, "bolts");
  const build = { result, rebuilding: null };
  await using app = await openPanel({ draft, rebuild: build });
  await expect.poll(app.model, SLOW).toBe("local");
  await button("Measure").click();
  await app.clickModel();
  // The same point can hit a face or its edge as the panel settles. Keep the very same reading.
  const measured = page.getByRole("status").filter({ hasText: /^(Area|Length)/ });
  await expect.element(measured, SLOW).toBeInTheDocument();
  const reading = measured.element().textContent;
  const download = Promise.withResolvers<void>();
  app.waiting.of = ["batch"];
  app.waiting.for = download.promise;
  const preview = {
    _tag: "ready",
    draftRevision: 3,
    batchId: ready.batchId,
    modelId: "checked",
    featureIds: {},
  } as const;
  await act(() => app.cad.set({ rebuild: { ...build, preview } }));
  const exact = row.getByRole("button", { name: "Now, from Onshape" });
  await expect.element(exact).toHaveAttribute("aria-pressed", "false");
  expect(measured.element().textContent).toBe(reading);
  await expect.element(label).toHaveTextContent("Local only3 features not shown");
  await button("Measure").click();
  await expect.poll(() => app.asked.at(-1)?._tag, SLOW).toBe("batch");
  // Let the blue measurement highlight clear before sampling the local face.
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(exact).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByText(/exact shape (is coming|in about)/i)).not.toBeInTheDocument();
  download.resolve();
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect.element(exact).toHaveAttribute("aria-pressed", "true");
  // Do not step backwards to the incomplete local result of the very same revision.
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4), ...rebuilt(result, 4) }));
  await expect
    .element(row.getByRole("button", { name: /Now, from Onshape.*Without your latest changes/ }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByText("Without your latest changes")).not.toBeInTheDocument();
  expect(app.model()).toBe("batch");
  await act(() => app.cad.set(rebuilt(rebuiltHere(4, "bolts"))));
  await expect.poll(app.model, SLOW).toBe("local");
});

it.each(["missing", "inaccessible"] as const)(
  "falls back if the exact file is %s",
  async (problem) => {
    const build = { result: rebuiltHere(3, "bolts"), rebuilding: null };
    await using app = await openPanel({ draft, rebuild: build });
    await expect.poll(app.model, SLOW).toBe("local");
    const lost = problem === "missing" ? app.replaced : app.inaccessible;
    lost.add(ready.batchId);
    const preview = {
      _tag: "ready",
      draftRevision: 3,
      batchId: ready.batchId,
      modelId: "gone",
      featureIds: {},
    } as const;
    await act(() => app.cad.set({ rebuild: { ...build, preview } }));
    await expect.element(page.getByText(/The exact shape is unavailable/), SLOW).toBeVisible();
    await expect.poll(app.model, SLOW).toBe("local");
    const retry = row.getByRole("button", { name: "Try again" });
    if (problem === "missing") {
      await expect.element(now).toHaveAttribute("aria-pressed", "true");
      await expect.element(retry).not.toBeInTheDocument();
    } else {
      lost.clear();
      await retry.click();
      await expect.poll(app.model, SLOW).toBe("batch");
      await expect
        .element(row.getByRole("button", { name: "Now, from Onshape" }))
        .toHaveAttribute("aria-pressed", "true");
    }
  },
);

it("shows a checked partial drawing and names the refusal even if the file goes away", async () => {
  const build = { rebuilding: null, result: withoutPreview(3) };
  const failure = {
    _tag: "failed",
    draftRevision: 3,
    problems: [{ ...problem(), name: "Post", reason: "No such option" }],
  } as const;
  const partial = {
    _tag: "partial",
    draftRevision: 3,
    batchId: ready.batchId,
    modelId: "checked",
    omitted: 2,
    featureIds: {},
  } as const;
  await using app = await openPanel({ draft, rebuild: { ...build, preview: failure } });
  const refused = app.panel.getByText(/Post.*No such option/);
  await expect.element(refused, SLOW).toBeVisible();
  // A cached picture may have the same color. Only a live model stays during the download.
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await expect.poll(app.model, SLOW).toBe("synced");
  const download = Promise.withResolvers<void>();
  app.waiting.of = ["batch"];
  app.waiting.for = download.promise;
  await act(() => app.cad.set({ rebuild: { ...build, preview: { ...failure, partial } } }));
  await expect.poll(() => app.asked.at(-1)?._tag, SLOW).toBe("batch");
  try {
    await expect.element(refused).toBeVisible();
    await expect
      .element(row.getByRole("button", { name: "Now, from Onshape. Incomplete" }))
      .toBeVisible();
    await app.panel.screenshot({ path: "__screenshots__/cad-panel/partial-downloading.png" });
    expect(app.model()).toBe("synced");
  } finally {
    download.resolve();
  }
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect.element(refused).toBeVisible();
  await expect.element(app.panel.getByText("2 features not shown")).toBeVisible();
  await expect.element(button("Undo")).toBeVisible();
  await expect.element(branch).not.toBeInTheDocument();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/partial-preview.png" });
  const missing = { ...partial, batchId: CadBatchId.make("missing"), modelId: "missing" };
  app.replaced.add(missing.batchId);
  await act(() =>
    app.cad.set({ rebuild: { ...build, preview: { ...failure, partial: missing } } }),
  );
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(refused).toBeVisible();
});

it("shows the feature refusal and the connection fallback in the same place", async () => {
  const build = { rebuilding: null, result: withoutPreview(3) };
  const problem = {
    featureId: OnshapeFeatureId.make("round"),
    name: "Round top",
    featureType: "fillet",
    status: "ERROR",
    reason: "Radius is too large.",
    parameterId: null,
    operationIndex: null,
    brokenBefore: false,
  } as const;
  await using app = await openPanel({
    draft,
    rebuild: { ...build, preview: { _tag: "failed", draftRevision: 3, problems: [problem] } },
  });
  await expect.element(app.panel.getByText(/Round top.*Radius is too large/), SLOW).toBeVisible();
  await act(() =>
    app.cad.set({
      rebuild: { ...build, preview: { _tag: "unavailable", draftRevision: 3, reason: "offline" } },
    }),
  );
  await expect.element(app.panel.getByText(/cannot reach Onshape/)).toBeVisible();
  await expect
    .element(app.panel.getByText(/Radius is too large|No preview of changes/))
    .not.toBeInTheDocument();
});

it("reports no preview only after the current edit finishes without a drawing", async () => {
  await using app = await openPanel({
    draft: draftOf(CHANGES, 2),
    ...rebuilt(withoutPreview(2)),
  });
  const title = app.panel.getByText("No preview of changes for this part");
  await expect.element(title, SLOW).toBeVisible();
  const status = title.element().closest("[role=status]")!;
  await expect
    .poll(() => status.textContent)
    .toContain(
      "Weaver cannot build “Timing belt” on this computer yet. So you see the part without your changes. Your changes are kept. Sending them checks them in Onshape.",
    );
  await expect.element(label).toHaveTextContent("Onshape Main");
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/shapes-no-preview.png" });
  // It is no problem of the change, so nothing here has the color of one.
  expect(status.querySelector(".text-warning-foreground")).toBeNull();
  expect(now.element().querySelector(".bg-warning")).toBeNull();
  await act(() => app.cad.set({ draft, ...rebuilt(withoutPreview(2), 3) }));
  await expect.element(title).not.toBeInTheDocument();
  await act(() => app.cad.set(rebuilt(withoutPreview(3))));
  await expect.element(title).toBeVisible();
  expect(status.isConnected).toBe(true);
});

it("still warns of a feature that failed in a part without a preview", async () => {
  const failedAt = (message: string) => {
    const featureId = OnshapeFeatureId.make("bolts");
    const features = rebuiltHere(3, "bolts").features.map((one) =>
      one.featureId === featureId ? ({ ...one, status: "ERROR" } as const) : one,
    );
    return { features, stop: { featureId, reason: "failed", message } } as const;
  };
  const tooLarge = failedAt("The hole is larger than the plate.");
  const { originalStop: _, ...result } = withoutPreview(3, tooLarge);
  await using app = await openPanel({ draft, ...rebuilt(result) });
  const title = app.panel.getByText("This computer cannot show your changes");
  await expect.element(title, SLOW).toBeVisible();
  await expect.element(app.panel).toMatchTextContent(/The hole is larger than the plate\./);
  await expect.element(app.panel).not.toMatchTextContent(/No preview of changes/);
});

it("shows a part of which only some solids are built here, and names those that may be others", async () => {
  const inParts = (names: ReadonlyArray<string>, leftOut: CadLocalResult["leftOut"] = []) =>
    withoutPreview(3, {
      partly: {
        modelId: "shape-3-in-parts",
        features: rebuiltHere(3).features,
        made: [{ partId: "here-1", name: "Plate" }],
        doubtful: names.map((name) => ({ partId: name, name })),
        leftOut,
      },
    });
  await using app = await openPanel({ draft, ...rebuilt(inParts(["Belt", "Gear"])) });
  await expect.element(now, SLOW).toHaveAttribute("aria-pressed", "true");
  const title = app.panel.getByText("2 parts may be out of date").first();
  await expect.element(title, SLOW).toBeVisible();
  await expect
    .element(app.panel)
    .toMatchTextContent(
      /Shown as before your changes: Belt, Gear\. Weaver cannot build “Timing belt” on this computer yet\. Sending your changes checks them in Onshape\./,
    );
  // Over the model as well, and that it is not Onshape's.
  await expect.element(label, SLOW).toHaveTextContent("Local only2 parts may be out of date");
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/shapes-in-parts.png" });
  // A repeat check of the same drawing does not retract a confirmed warning.
  await act(() => app.cad.set(rebuilt(inParts(["Belt", "Gear"]), 3)));
  expect
    .soft(app.panel.element().textContent)
    .toContain("Shown as before your changes: Belt, Gear");
  expect.soft(now.element().querySelector(".bg-warning")).not.toBeNull();
  expect.soft(label.element().textContent).toBe("Local only2 parts may be out of date");
  // All that changed is there. Then nothing more is to say than that Onshape has not checked it.
  await act(() => app.cad.set(rebuilt(inParts([]))));
  await expect.element(app.panel).not.toMatchTextContent(/may be out of date/);
  await expect.element(label).toHaveTextContent("Local only");
  expect(now.element().querySelector(".bg-warning")).toBeNull();
  // Neither does a part go missing without a word.
  const { partly } = inParts([]);
  await act(() =>
    app.cad.set(rebuilt({ ...inParts([]), partly: { ...partly!, missesParts: true } })),
  );
  await expect.element(app.panel.getByText("Some of your changes are not shown")).toBeVisible();
  // A change that is not in it is always said.
  const { leftOut } = rebuiltHere(3, "bolts");
  await act(() => app.cad.set(rebuilt(inParts([], leftOut))));
  await expect.element(app.panel.getByText("Some of your changes are not shown")).toBeVisible();
  await expect.element(app.panel).toMatchTextContent(/Your changes that are not shown: Hole 4\./);
});

it("names what stops the draft, too, in a part without a preview, for as long as it is so", async () => {
  const why = "This computer does not rebuild the original part as Onshape does.";
  const originalStop = { featureId: null, reason: "differs-from-onshape", message: why } as const;
  const stop = { ...rebuiltHere(3, "bolts").stop!, unbuildable: "Bolt holes", noShapeWhy: why };
  const { features } = rebuiltHere(3, "bolts");
  const unbuildable = rebuilt(withoutPreview(3, { features, stop, originalStop }));
  await using app = await openPanel({ draft, ...unbuildable });
  const said = app.panel.getByText(/Weaver cannot build “Bolt holes” on this computer yet\./);
  await expect.element(said, SLOW).toBeVisible();
  await expect.element(app.panel).toMatchTextContent(/yet\. This computer does not rebuild/);
  await expect.element(app.panel.getByText("No preview of changes for this part")).toBeVisible();
  // The next change can have taken that feature out. Neither stop belongs to it.
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4), ...unbuildable }));
  await expect.element(said).not.toBeInTheDocument();
  await expect.element(app.panel.getByText(new RegExp(`^${why}`))).not.toBeInTheDocument();
  const late = "This took too long to build on this computer, so it was stopped.";
  const ended = { featureId: null, reason: "out-of-time", message: `${late} ${why}` } as const;
  await act(() => app.cad.set(rebuilt(withoutPreview(4, { features, stop: ended, originalStop }))));
  await expect.element(app.panel.getByText(new RegExp(`^${late}`))).toBeVisible();
  // The original ends there, too, and that is the reason to give.
  const both = { ...ended, noShapeWhy: why };
  await act(() =>
    app.cad.set(rebuilt(withoutPreview(4, { features, stop: both, originalStop: both }))),
  );
  await expect.element(app.panel.getByText(new RegExp(`^${late}`))).toBeVisible();
  // The draft is without the feature that stops the original, and was built to its end.
  const { originalStop: belt } = withoutPreview(4);
  const rest = {
    featureId: null,
    reason: "not-compared",
    message: "It was not compared.",
  } as const;
  const { features: all } = rebuiltHere(4);
  await act(() =>
    app.cad.set(
      rebuilt(withoutPreview(4, { features: all, leftOut: [], stop: rest, originalStop: belt! })),
    ),
  );
  await expect
    .element(app.panel.getByText(/^Weaver cannot build “Timing belt” on this computer yet\./))
    .toBeVisible();
});

it("says nothing of a missing preview once Onshape has the changes", async () => {
  await using app = await openPanel({ draft, ...rebuilt(withoutPreview(3)) });
  const title = app.panel.getByText("No preview of changes for this part");
  await expect.element(title, SLOW).toBeVisible();
  for (const state of [
    { _tag: "checking" },
    { _tag: "failed", failure: { _tag: "rebuild-failed", problems: [problem()] } },
    { _tag: "ready-to-merge", problems: [] },
    { _tag: "merged", ...merge },
  ] satisfies ReadonlyArray<CadBatchState>) {
    await act(() => app.cad.set({ batch: batchOf(state) }));
    await expect.element(title).not.toBeInTheDocument();
    await main.click();
    await expect.element(main).toHaveAttribute("aria-pressed", "true");
    await expect.element(title).not.toBeInTheDocument();
  }
  // What was changed after it was sent is only here.
  const newer = { draft: draftOf(CHANGES, 4), ...rebuilt(withoutPreview(4)) };
  await act(() =>
    app.cad.set({ ...newer, batch: batchOf({ _tag: "ready-to-merge", problems: [] }) }),
  );
  await main.click();
  await expect.element(title).toBeVisible();
  // Without it the changes are only here again.
  await act(() => app.cad.set({ batch: null }));
  await expect.element(title).toBeVisible();
});

it("says what is shown instead only while that is on screen", async () => {
  await using app = await openPanel({ draft, batch: ready, ...rebuilt(untrusted(3)) });
  const instead = app.panel.getByText(/So you see the part as it is in Onshape/);
  // The branch has the changes, and Onshape built it.
  await expect.element(branch, SLOW).toHaveAttribute("aria-pressed", "true");
  await expect.element(instead).not.toBeInTheDocument();
  await main.click();
  await expect.element(instead).toBeVisible();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/shapes-main-beside-branch.png" });
  // A part that has never been in Onshape has nothing else to show.
  const started = { ...draft, manifest: null };
  await act(() => app.cad.set({ draft: started, batch: null, ...rebuilt(untrusted(3)) }));
  await expect.element(app.panel).toMatchTextContent(/So there is no shape to show\./);
  await expect.element(instead).not.toBeInTheDocument();
});

it("marks a branch as ready only while it is, and not where its shape is another", async () => {
  const isMarked = (color: "bg-success" | "bg-warning") => () =>
    page
      .getByRole("button", { name: /^Branch, from Onshape/ })
      .element()
      .querySelector(`.${color}`) !== null;
  await using app = await openPanel({ draft, batch: ready, ...rebuilt(null) });
  await expect.poll(isMarked("bg-success")).toBe(true);
  const place = { min: [0, 0, 0], max: [0.01, 0.01, 0.01], off: 0.005 } as const;
  const places = [{ ...place, material: "less", faceIds: [], featureIds: [] }] as const;
  const shape = { _tag: "differs", places, placeCount: 1, parts: { here: 1, onshape: 1 } } as const;
  const another = batchOf({ _tag: "ready-to-merge", problems: [], shape });
  await act(() => app.cad.set({ batch: another }));
  await expect.poll(isMarked("bg-warning")).toBe(true);
  expect(isMarked("bg-success")()).toBe(false);
  await expect
    .element(page.getByRole("button", { name: /differs from the preview/ }))
    .toBeVisible();
  // A merge that is under way has found out nothing new.
  await act(() => app.cad.set({ batch: batchOf({ _tag: "merging" }) }));
  await expect.poll(isMarked("bg-warning")).toBe(false);
  expect(isMarked("bg-success")()).toBe(false);
});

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
    if (says !== "Not sent")
      await expect.element(row.getByText("Onshape ·", { exact: true })).toBeVisible();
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

it("has no place for main while Onshape has never seen the part", async () => {
  const newPart = { ...draftOf(CHANGES, 90), manifest: null, baseFeatures: [] };
  // The branch is of the part that was open before.
  await using app = await openPanel(
    { draft: newPart, batch: ready, ...rebuilt(null, 90) },
    { width: 420 },
  );
  await expect.element(now).toBeDisabled();
  await expect.element(main).not.toBeInTheDocument();
  await expect.element(branch).not.toBeInTheDocument();
  // Its card leaves the toolbar and the feature list of the open part free, however narrow the panel is.
  await act(() => app.cad.set(rebuilt(rebuiltHere(90))));
  await expect.element(button("Undo")).toBeInViewport({ ratio: 1 });
  const card = app.panel.getByRole("region", { name: "Ready to merge" }).element();
  const tools = app.panel.getByRole("toolbar", { name: "Model tools" }).element();
  expect(card.getBoundingClientRect().left).toBeGreaterThan(tools.getBoundingClientRect().right);
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/shapes-other-part.png" });
  await act(() => app.cad.set({ batch: null }));
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  await expect.element(now).toHaveAttribute("tabindex", "0");
  await expect.element(label, SLOW).toMatchTextContent(/^Local only/);
  await expect.element(row.getByText("Not sent", { exact: true })).toBeVisible();
  await expect.element(button(/^Send to Onshape/)).toBeVisible();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/shapes-new-part.png" });

  // On a short display, opening the link form still leaves room to edit the part.
  await page.viewport(1500, 520);
  await button(/^Send to Onshape/).click();
  await expect
    .element(page.getByRole("textbox", { name: "Onshape Part Studio link" }))
    .toBeVisible();
  await button("5 features").click();
  const plate = button(/^Plate (?!outline)/);
  await plate.click();
  const depth = page.getByRole("textbox", { name: /^Plate Depth/ }).first();
  await depth.click();
  await expect.element(depth).toHaveFocus();
  await expect.element(depth).toBeInViewport({ ratio: 1 });
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/steady-short-link.png" });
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
  await expectPicture(now, "local");
  await main.click();
  const older = row.getByRole("button", { name: /Without your latest changes/ });
  await expect.element(older).not.toBeInTheDocument();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4), ...rebuilt(rebuiltHere(3), 4) }));
  await expect.element(older).toBeVisible();
  const picture = await expectPicture(older, "local");
  expect(Number(getComputedStyle(picture).opacity)).toBeLessThan(0.5);
  await act(() => app.cad.set(rebuilt(rebuiltHere(4))));
  await expect.element(older).not.toBeInTheDocument();
});

it("never shows one thread's picture in another's row", async () => {
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(3)) });
  await expectPicture(now, "local");
  await app.goTo(stuckThread);
  await expect.element(page.getByText(/^Answer 0 for thread-stuck/)).toBeVisible();
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  await expectNoPicture(now);
  await app.goTo(thread);
  await expectPicture(now, "local");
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
  const preview = await expectPicture(now, "local");
  const older = /Without your latest changes/;
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4), ...rebuilt(rebuiltHere(4)) }));
  await expect.element(label).toMatchTextContent(older);
  await expect.element(depth).toHaveValue("0.3");
  await expect.element(depth).toHaveFocus();
  // Faint, because this is not the newest shape.
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  await expect.element(preview).toHaveAttribute("data-preview", "older");
  expect(Number(getComputedStyle(preview).opacity)).toBeLessThan(0.5);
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
      ...rebuilt(untrusted(6)),
    }),
  );
  await expect.element(label).toMatchTextContent(/^Local only/);
  await expect.element(app.panel).toMatchTextContent(/This part does not come out here/);
  await expect.element(app.panel).not.toMatchTextContent(/So you see|So there is no shape/);
  await expect.element(measured).toBeInTheDocument();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 7), ...rebuilt(rebuiltHere(7)) }));
  await button("Measure").click();
  await expect.element(label, SLOW).not.toMatchTextContent(older);

  await act(() => app.cad.set({ batch: ready }));
  await expect.element(branch).toHaveAttribute("aria-pressed", "true");
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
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

it("does not say that there is no shape while the user measures on one", async () => {
  // Started here, so there is no other shape.
  const started = (revision: number) => ({ ...draftOf(CHANGES, revision), manifest: null });
  await using app = await openPanel({ draft: started(3), ...rebuilt(rebuiltHere(3)) });
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await button("Measure").click();
  await app.clickModel();
  const measured = page.getByRole("status").filter({ hasText: "Area" });
  await expect.element(measured, SLOW).toBeInTheDocument();
  await act(() => app.cad.set({ draft: started(4), ...rebuilt(untrusted(4)) }));
  await expect.element(app.panel).toMatchTextContent(/This part does not come out here/);
  await expect.element(label).toMatchTextContent(/^Local only/);
  await expect.element(measured).toBeInTheDocument();
  await expect.element(app.panel).not.toMatchTextContent(/So there is no shape/);
});

it("goes on to the next shape when one could not be read while measuring", async () => {
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(4)) });
  app.replaced.add(rebuiltHere(4).modelId!);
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

  // The canvas can show local pixels before the viewer is ready. Fillet is
  // aria-disabled in both states, but the reason changes once Measure is live.
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  const fillet = button("Add fillet");
  await expect.element(fillet).toHaveAttribute("aria-disabled", "true");
  await fillet.click({ force: true });
  await expect.element(page.getByRole("alert")).toMatchTextContent(/needs a shape from Onshape/);
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/shapes-tool-refused.png" });
  await expect.element(fillet).toHaveAttribute("aria-pressed", "false");
  await main.click();
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(page.getByText(/needs a shape from Onshape/)).not.toBeInTheDocument();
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

it("names the visible shape without requesting a rebuild from an older server", async () => {
  await using app = await openPanel({ draft, batch: ready }, { on: plainThread });
  await expect.element(button("With changes")).toHaveAttribute("aria-pressed", "true");
  await expect.element(row).not.toBeInTheDocument();
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect.element(label).toHaveTextContent("Onshape · Temporary branch");
  await act(() => app.cad.set({ batch: null }));
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(label).toHaveTextContent("Onshape Main");
  await expect.element(page.getByText("The model does not show your changes yet.")).toBeVisible();
  expect(app.asked.some(({ _tag }) => _tag === "local")).toBe(false);
});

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

// Whether anybody sees it. For a screen reader it is there in any case.
const isSeen = (locator: typeof label) => {
  const { x, y, width, height } = locator.element().getBoundingClientRect();
  return locator.element().contains(document.elementFromPoint(x + width / 2, y + height / 2));
};
it("S1 to S4 names the shape above the model only where the row does not, and warns in any case", async () => {
  await using app = await openPanel({ draft: later, ...rebuilt(rebuiltHere(30)) });
  await expect.poll(app.model, SLOW).toBe("local");
  const source = page.getByRole("img", { name: "Local only. Not checked by Onshape" });
  await expect.element(source).toBeInTheDocument();
  expect(isSeen(source)).toBe(false);
  await expect.element(now).toHaveAccessibleName(/Not checked by Onshape$/);
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/said-once.png" });
  await button("Hide shapes").click();
  await vi.waitFor(() => expect(isSeen(source)).toBe(true));
  await button("Show shapes").click();
  await vi.waitFor(() => expect(isSeen(source)).toBe(false));
  // The shape is of the draft before the last edit.
  await act(() => app.cad.set({ draft: { ...later, revision: 31 } }));
  const warning = page.getByText("Without your latest changes");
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
  const source = page.getByRole("img", { name: "Local only. Not checked by Onshape" });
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
      await expect
        .element(label)
        .toHaveTextContent("Local onlyWithout your latest changes3 features not shown");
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
    await expect.element(control).toBeVisible();
    await gears.click();
    await expect.poll(app.model, SLOW).toBe("milestone");
    await now.click();
    await expect.poll(app.model, SLOW).toBe("local");
    await press("b");
    try {
      await expect.poll(app.model, SLOW).toBe("milestone");
      await expect.element(control).toBeVisible();
    } finally {
      await letGo("b");
    }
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

it("keeps both part names typed after Send even while the first save is off screen", async () => {
  const given = { count: 1, min: [0, 0, 0], max: [1, 1, 1] } as const;
  const ownParts = ["Gusset", "Spacer"].map((label) => ({
    label,
    madeBy: OnshapeFeatureId.make(label),
    nth: 0,
    given,
  }));
  const operations = [
    ...CHANGES,
    ...ownParts.map(({ label }) => ({
      _tag: "add-feature" as const,
      feature: feature(label, "extrude", label),
      afterFeatureId: null,
    })),
  ];
  const changed = draftOf(operations, 30);
  const workingFeatures = applyOperations(changed.baseFeatures, operations);
  await using app = await openPanel(
    {
      draft: { ...changed, workingFeatures },
      ...rebuilt(rebuiltHere(30, null, { ownParts })),
    },
    { on: threadWithHistory("thread-rename-after-send", 1) },
  );
  const reply = Promise.withResolvers<void>();
  app.cad.holdApply(reply.promise);
  await button(/^Send to Onshape/).click();
  await expect
    .poll(() => app.cad.calls)
    .toMatchObject([{ method: "apply", input: { revision: 30 } }]);
  await button("5 changes").click();
  const read = Promise.withResolvers<void>();
  app.cad.holdDrafts(read.promise);
  for (const { label } of ownParts) {
    await button("Rename " + label).click();
    await page
      .getByRole("textbox", { name: "Name of the part" })
      .last()
      .fill("New " + label);
    await userEvent.keyboard("{Enter}");
  }
  expect(app.cad.draft()?.revision).toBe(30);
  reply.resolve();
  await expect
    .poll(() => app.cad.draft()?.partLooks?.map(({ name }) => name))
    .toEqual(["New Gusset", "New Spacer"]);
  read.resolve();
  await expect.element(button("Rename New Spacer")).toBeVisible();
});

it("renames the user's own new parts in the list of changes, and nobody else's", async () => {
  const given = { count: 1, min: [0, 0, 0], max: [1, 1, 1] } as const;
  const lookAt = (madeBy: string) => ({ madeBy: OnshapeFeatureId.make(madeBy), nth: 0, given });
  const color = [110, 115, 120] as const;
  const gusset = { ...lookAt("gusset"), name: "Gusset", color };
  const plate = { ...lookAt("plate"), name: "Plate of theirs" };
  const ownParts = [
    { label: "Gusset", ...lookAt("gusset"), look: gusset },
    { label: "Part 2", ...lookAt("spacer") },
  ];
  const drawnHere = ["gusset", "spacer"].map((id) => ({
    _tag: "add-feature" as const,
    feature: feature(id, "extrude", id),
    afterFeatureId: null,
  }));
  const operations = [...CHANGES, ...drawnHere];
  const changed = draftOf(operations, 30);
  const workingFeatures = applyOperations(changed.baseFeatures, operations);
  const drawn = { ...changed, workingFeatures, partLooks: [plate, gusset] };
  const rebuildOf = (revision: number, parts: typeof ownParts) => ({
    rebuilding: null,
    result: rebuiltHere(revision, null, { ownParts: parts }),
  });
  await using app = await openPanel(
    { draft: drawn, rebuild: rebuildOf(30, ownParts) },
    { on: threadWithHistory("thread-rename", 1) },
  );
  const { cad } = app;
  // The one without a name is no change.
  await button("7 changes").click();
  const changes = page.getByRole("list", { name: "Changes" });
  await expect.element(changes.getByText("Plate of theirs")).toBeVisible();
  await expect.element(button("Rename Plate of theirs")).not.toBeInTheDocument();
  const additions = changes.getByRole("img", { name: "New part" });
  await vi.waitFor(() => expect(additions.elements()).toHaveLength(2));
  await expect
    .element(
      changes
        .getByRole("listitem")
        .filter({ hasText: "Plate of theirs" })
        .getByRole("img", { name: "New part" }),
    )
    .not.toBeInTheDocument();
  const field = changes.getByRole("textbox", { name: "Name of the part" });

  // Escape, an empty name and the same name save nothing.
  for (const [text, key] of [
    ["Something else", "{Escape}"],
    ["  ", "{Enter}"],
    ["Gusset", "{Enter}"],
  ] as const) {
    await button("Rename Gusset").click();
    await field.fill(text);
    await userEvent.keyboard(key);
    await expect.element(field).not.toBeInTheDocument();
    // The keyboard goes on from there.
    await expect.element(button("Rename Gusset")).toHaveFocus();
  }
  const saved = () => cad.draft()?.partLooks;
  expect(cad.draft()?.revision).toBe(30);

  await button("Rename Gusset").click();
  await field.fill(" Tower gusset ");
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Rename Tower gusset")).toBeVisible();
  // Before the next rebuild is there. Leaving the field saves too.
  await button("Rename Part 2").click();
  await field.fill("Spacer");
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/rename-part.png" });
  await changes.getByText("Plate of theirs").click();
  await expect.element(button("Rename Spacer")).toBeVisible();
  await vi.waitFor(() => expect(additions.elements()).toHaveLength(2));
  await expect.element(button("8 changes")).toBeVisible();
  const spacer = { ...lookAt("spacer"), name: "Spacer" };
  const both = [plate, { ...gusset, name: "Tower gusset" }, spacer];
  expect(saved()).toEqual(both);

  // Again at once, also before the rebuild knows the name.
  await button("Rename Spacer").click();
  await field.fill("Short spacer");
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Rename Short spacer")).toBeVisible();

  // The agent names and colors it while the user types. Nothing of that is replaced without a word.
  await button("Rename Short spacer").click();
  await field.fill("Long spacer");
  const byAgent = [plate, gusset, { ...spacer, name: "Spacer B", color }];
  await act(() => cad.set({ draft: { ...drawn, revision: 40, partLooks: byAgent } }));
  await expect.element(button("Rename Gusset")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(changes.getByRole("alert"))
    .toMatchTextContent(/^This changed to Spacer B while you were typing\./);
  await expect.element(field).toHaveValue("Long spacer");
  expect(saved()).toEqual(byAgent);
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Rename Long spacer")).toBeVisible();
  expect(saved()).toEqual([plate, gusset, { ...spacer, name: "Long spacer", color }]);

  // While a save is on its way, nothing newer can be typed that its answer would close.
  let answer = () => {};
  cad.answerSaves(new Promise((resolve) => (answer = resolve)));
  await button("Rename Long spacer").click();
  await field.fill("Wide spacer");
  await userEvent.keyboard("{Enter}");
  await expect.element(field).toHaveAttribute("readonly");
  // The user goes on to another part, where the answer must not disturb them.
  await button("Rename Gusset").click();
  await field.first().fill("Unfinished");
  answer();
  cad.answerSaves(null);
  await expect.element(button("Rename Wide spacer")).toBeVisible();
  await expect.element(field).toHaveValue("Unfinished");
  await expect.element(field).toHaveFocus();
  const wide = { ...spacer, name: "Wide spacer", color };
  expect(saved()).toEqual([plate, gusset, wide]);

  // Two unfinished names at once, and then a batch takes the list away. Both are said, where they can be read.
  const theirs = {
    ...drawn,
    revision: 60,
    partLooks: [plate, { ...gusset, name: "Theirs" }, wide],
  };
  await act(() => cad.set({ draft: theirs }));
  await userEvent.keyboard("{Enter}");
  const alert = page.getByRole("alert");
  await expect.element(alert).toMatchTextContent(/^This changed to Theirs while you were typing\./);
  await button("Rename Wide spacer").click();
  await field.last().fill("Also typed");
  await act(() => cad.set({ batch: batchOf({ _tag: "applying", appliedOperations: 0 }) }));
  await expect.element(changes).not.toBeInTheDocument();
  await expect
    .element(alert)
    .toMatchTextContent(
      /^Unfinished was not saved\. Its field closed.*Also typed was not saved\. Its field closed/,
    );
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/rename-lost.png" });
  await button("Got it").click();
  await expect.element(alert).not.toBeInTheDocument();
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

it("keeps what the user types for a part that the agent names, moves or deletes meanwhile", async () => {
  const at = (from: number) => ({ count: 1, min: [from, 0, 0], max: [from + 1, 1, 1] }) as const;
  const spacer = { madeBy: OnshapeFeatureId.make("spacer"), nth: 0, given: at(0) };
  const color = [110, 115, 120] as const;
  const add = { _tag: "add-feature", feature: feature("spacer", "extrude", "spacer") } as const;
  const operations = [...CHANGES, { ...add, afterFeatureId: null }];
  const changed = draftOf(operations, 30);
  const workingFeatures = applyOperations(changed.baseFeatures, operations);
  const draftWith = (revision: number, ...partLooks: ReadonlyArray<CadPartLook>) => ({
    draft: { ...changed, workingFeatures, revision, partLooks },
  });
  type OwnParts = NonNullable<CadLocalResult["ownParts"]>;
  const rebuildWith = (revision: number, ...ownParts: OwnParts) => ({
    rebuild: { rebuilding: null, result: rebuiltHere(revision, null, { ownParts }) },
  });
  await using app = await openPanel(
    { ...draftWith(30), ...rebuildWith(30, { label: "Part 1", ...spacer }) },
    { on: threadWithHistory("thread-rename-agent", 1) },
  );
  const { cad } = app;
  const saved = () => cad.draft()?.partLooks;
  await button("4 changes").click();
  const changes = page.getByRole("list", { name: "Changes" });
  const field = changes.getByRole("textbox", { name: "Name of the part" });
  const alert = page.getByRole("alert");

  // It gets its first name while the user types one.
  await button("Rename Part 1").click();
  await field.fill("Mine");
  const theirs = { ...spacer, name: "Theirs", color };
  await act(() => cad.set(draftWith(31, theirs)));
  await expect.element(changes.getByText("New name and color")).toBeVisible();
  await expect.element(field).toHaveValue("Mine");
  await userEvent.keyboard("{Enter}");
  await expect.element(alert).toMatchTextContent(/^This changed to Theirs while you were typing\./);
  await userEvent.keyboard("{Escape}");
  expect(saved()).toEqual([theirs]);

  // The undo of a name and a color, before the rebuild knows of it, brings neither back.
  await act(() =>
    cad.set({ ...draftWith(32), ...rebuildWith(31, { label: "Theirs", ...spacer, look: theirs }) }),
  );
  await button("Rename Theirs").click();
  await field.fill("Mine");
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Rename Mine")).toBeVisible();
  expect(saved()).toEqual([{ ...spacer, name: "Mine" }]);

  // Somebody gave the name that the user is typing, and took it back. Only the rebuild still has it.
  const bare = { label: "Part 1", ...spacer };
  await act(() => cad.set({ ...draftWith(34), ...rebuildWith(34, bare) }));
  await button("Rename Part 1").click();
  await field.fill("Mine");
  const once = { label: "Mine", ...spacer, look: { ...spacer, name: "Mine" } };
  await act(() => cad.set({ ...draftWith(35), ...rebuildWith(34, once) }));
  await userEvent.keyboard("{Enter}");
  await expect.element(field).not.toBeInTheDocument();
  expect(saved()).toEqual([{ ...spacer, name: "Mine" }]);

  // Its size has changed since it was named. What was noted then goes on finding it, also at once again.
  const mine = { ...spacer, name: "Mine", color };
  const larger = { ...spacer, given: { ...at(0), max: [4, 1, 1] } as const };
  await act(() =>
    cad.set({
      ...draftWith(37, mine),
      ...rebuildWith(36, { label: "Mine", ...larger, look: mine }),
    }),
  );
  for (const [from, to] of [
    ["Mine", "Larger"],
    ["Larger", "Largest"],
  ] as const) {
    await button(`Rename ${from}`).click();
    await field.fill(to);
    await userEvent.keyboard("{Enter}");
    await expect.element(button(`Rename ${to}`)).toBeVisible();
    expect(saved()).toEqual([{ ...mine, name: to }]);
  }

  // Another part has its number now. The name stays with its own, and is not replaced from here, not even
  // when the other one was called the same.
  const other = { label: "Part 1", ...spacer, given: at(5) };
  const alike = { ...other, label: "Mine", look: { ...mine, given: at(5) } };
  for (const [revision, part] of [
    [40, other],
    [41, alike],
  ] as const) {
    await act(() => cad.set({ ...draftWith(revision, mine), ...rebuildWith(40, part) }));
    await expect.element(button(/^Rename/)).not.toBeInTheDocument();
    await expect.element(changes.getByText("Mine")).toBeVisible();
  }

  // Nor does the field close as if its name were saved, when the other one has just that name.
  await act(() =>
    cad.set({ ...draftWith(42), ...rebuildWith(42, { label: "Part 1", ...spacer }) }),
  );
  await button("Rename Part 1").click();
  await field.fill("Mine");
  await act(() => cad.set({ ...draftWith(43, alike.look), ...rebuildWith(43, alike) }));
  await expect.element(changes.getByText("New name and color")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(alert).toMatchTextContent(/^The draft just changed somewhere else\./);
  await expect.element(field).toHaveValue("Mine");
  await userEvent.keyboard("{Escape}");

  // The same with the field open. However often the user says so, it is not for the other one.
  await act(() => cad.set({ ...draftWith(45), ...rebuildWith(45, other) }));
  await button("Rename Part 1").click();
  await field.fill("Wrong one");
  await act(() => cad.set(rebuildWith(45, { ...other, given: at(9) })));
  for (const _enter of [1, 2]) {
    await userEvent.keyboard("{Enter}");
    await expect.element(alert).toMatchTextContent(/^The draft just changed somewhere else\./);
  }
  expect(cad.draft()?.revision).toBe(45);
  await userEvent.keyboard("{Escape}");

  // Its feature is deleted, and the rebuild does not know yet.
  await button("Rename Part 1").click();
  await field.fill("Too late");
  const without = workingFeatures.filter(({ featureId }) => featureId !== "spacer");
  const deleted = { ...changed, revision: 46, workingFeatures: without, operations: [...CHANGES] };
  await act(() => cad.set({ draft: deleted }));
  await expect.element(button("3 changes")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(alert).toMatchTextContent(/^The draft just changed somewhere else\./);
  await expect.element(field).toHaveValue("Too late");
  expect(cad.draft()?.revision).toBe(46);

  // Then the whole list goes, and with it the field.
  await act(() => cad.set({ draft: draftOf([], 47), rebuild: { rebuilding: 47, result: null } }));
  await expect.element(changes).not.toBeInTheDocument();
  await expect.element(alert).toMatchTextContent(/^Too late was not saved\./);
  await button("Got it").click();
  await expect.element(alert).not.toBeInTheDocument();

  // The same when somebody applies the draft in another window, which takes the list away.
  await act(() =>
    cad.set({ ...draftWith(48), ...rebuildWith(48, { label: "Part 1", ...spacer }) }),
  );
  await button("Rename Part 1").click();
  await field.fill("Half typed");
  const applying = batchOf({ _tag: "applying", appliedOperations: 0 });
  await act(() => cad.set({ batch: applying }));
  await expect.element(changes).not.toBeInTheDocument();
  await expect.element(page.getByText(/^Half typed was not saved\./)).toBeVisible();
  await button("Got it").click();
  await expect.element(alert).not.toBeInTheDocument();
});

it.each([380, 760])(
  "a long name that was not saved leaves the card its room, %i px",
  async (width) => {
    const spacer = {
      madeBy: OnshapeFeatureId.make("spacer"),
      nth: 0,
      given: { count: 1, min: [0, 0, 0], max: [1, 1, 1] },
    } as const;
    const add = { _tag: "add-feature", feature: feature("spacer", "extrude", "spacer") } as const;
    const operations = [...CHANGES, { ...add, afterFeatureId: null }];
    const changed = draftOf(operations, 30);
    const workingFeatures = applyOperations(changed.baseFeatures, operations);
    const ownParts = [{ label: "Part 1", ...spacer }];
    await using app = await openPanel(
      { draft: { ...changed, workingFeatures }, ...rebuilt(rebuiltHere(30, null, { ownParts })) },
      { width, on: threadWithHistory(`thread-rename-long-${width}`, 1) },
    );
    await page.viewport(1500, 410);
    await button("4 changes").click();
    await button("Rename Part 1").click();
    await page.getByRole("textbox", { name: "Name of the part" }).fill("W".repeat(256));
    const applying = batchOf({ _tag: "applying", appliedOperations: 0 });
    await act(() => app.cad.set({ batch: applying }));
    await expect.element(page.getByRole("alert")).toMatchTextContent(/^W+ was not saved\./);
    // A click tells that nothing covers it.
    await page.getByText(/Create a temporary branch/).click();
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/rename-lost-long-${width}.png` });
    await button("Got it").click();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  },
);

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

const sizeDraft = (revision: number, expression: string, version = SYNCED) => ({
  ...draftOf([], revision, version),
  variableChanges: [
    { elementId: OnshapeElementId.make("8".repeat(24)), name: "width", expression },
  ],
});

// An Undo and typing the old value both leave no rows on the old base. The
// old file must not pass for Main, nor may its replacement flash the sent size.
it.each(["Undo", "typed", "different value", "two studios"])(
  "shows the restored size through fast Send in the part (%s)",
  async (action) => {
    // Changes are saved in ID order, but the studios can arrive in either order.
    const height = { elementId: OnshapeElementId.make("9".repeat(24)), name: "height" };
    const sizes = (revision: number, expression: string, version = SYNCED) => {
      const draft = sizeDraft(revision, expression, version);
      if (action === "two studios") draft.variableChanges.push({ ...height, expression });
      return draft;
    };
    const sent = sizes(3, "60 mm");
    const plan = { ...ready.plan, operations: [], variableChanges: sent.variableChanges };
    const batch = batchOf(
      { _tag: "merged", ...merge },
      { plan, agreed: {}, finishing: "updating" },
    );
    const tables = (expression: string) =>
      sent.variableChanges.toReversed().map(({ elementId, name }) => ({
        elementId,
        name: "Sizes",
        variables: [{ name, expression, type: "LENGTH", value: expression, description: "" }],
      }));
    await using app = await openPanel(
      { draft: { ...sent, variableStudios: tables("36 mm") }, ...rebuilt(rebuiltHere(3)) },
      { on: threadWithHistory(`thread-restored-${action}`, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    await act(() => app.cad.set({ batch }));
    await act(() =>
      app.cad.set({
        draft: { ...draftOf([], 4), variableStudios: tables("36 mm") },
        ...rebuilt(null),
      }),
    );
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    const count = app.asked.length;
    const onMain = page.getByRole("img", { name: /^Onshape Main/ });
    expect.soft(onMain.elements()).toHaveLength(0);
    expect.soft(now.elements()[0]?.getAttribute("aria-pressed")).toBe("true");
    expect.soft(main.elements()[0]?.hasAttribute("disabled")).toBe(true);
    const value = action === "different value" ? "52 mm" : "36 mm";
    const next = { ...sizes(6, value, MOVED), variableStudios: tables("60 mm") };
    if (action === "typed") await act(() => app.cad.set(rebuilt(null, 6)));
    await act(() => app.cad.set({ draft: next, shapeStoredAt: "2026-03-18T09:00:00.000Z" }));
    if (action === "different value") {
      await expect
        .poll(() => app.asked.at(-1), SLOW)
        .toMatchObject({ _tag: "synced", base: { microversionId: MOVED } });
      return;
    }
    if (action === "Undo") await act(() => app.cad.set(rebuilt(null, 6)));
    await expect.element(row).toBeVisible();
    expect.soft(onMain.elements()).toHaveLength(0);
    expect
      .soft(page.getByText(/Without your latest changes|parts? may be out of date/).elements())
      .toHaveLength(0);
    // A retained file has the right dimensions but its edge IDs belong to the old base.
    expect.soft(button("Add fillet").element()).toHaveAttribute("aria-disabled", "true");
    expect.soft(button("Circle an area to ask about").element()).toBeDisabled();
    // The queued Send can replace the first receipt before the worker returns.
    const again = {
      batchId: CadBatchId.make("return"),
      plan: {
        ...plan,
        source: next.manifest!.source,
        draftRevision: 6,
        variableChanges: next.variableChanges,
      },
      checkedAgainst: MOVED,
      agreed: {},
    };
    await act(() => app.cad.set({ batch: batchOf({ _tag: "checking" }, again) }));
    expect.soft(now.elements()[0]?.getAttribute("aria-pressed")).toBe("true");
    expect.soft(onMain.elements()).toHaveLength(0);
    await act(() => app.cad.set(rebuilt(rebuiltHere(6))));
    await expect.poll(app.model, SLOW).toBe("local");
    expect(app.asked.slice(count)).toMatchObject([{ _tag: "local", draftRevision: 6 }]);
    await expect.element(main).toBeEnabled();
    await expect.element(now).toHaveAttribute("aria-pressed", "true");
    await act(() =>
      app.cad.set({
        batch: batchOf(
          { _tag: "merged", ...merge, mergedInto: MOVED, microversionId: ready.checkedBranch! },
          again,
        ),
      }),
    );
    expect(app.model()).toBe("local");
    await act(() => app.cad.set({ draft: draftOf([], 7, ready.checkedBranch!), ...rebuilt(null) }));
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(onMain).toBeVisible();
    await expect.element(button("Add fillet")).not.toHaveAttribute("aria-disabled", "true");
  },
);

// The file can win the race with readDraft. A later receipt must not replace that file
// with Main if the same sizes survive, or retain it if those sizes were changed.
it.each(["48 mm", "36 mm"])("checks late size rows against %s after Send", async (expression) => {
  const { Model } = cadPanelSlots;
  using _slot = { [Symbol.dispose]: () => void Object.assign(cadPanelSlots, { Model }) };
  const live: { size: string | undefined } = { size: undefined };
  Object.assign(cadPanelSlots, {
    Model: (props: CadModelSlotProps) => (
      <Model {...props}>
        {(phase, viewer, facts, ...rest) => {
          if (viewer && facts?.source._tag === "local" && facts.source.draftRevision === 4)
            live.size = facts.sizes?.[0]?.expression;
          return props.children(phase, viewer, facts, ...rest);
        }}
      </Model>
    ),
  });
  const sent = sizeDraft(3, "60 mm");
  const fields = {
    plan: { ...ready.plan, operations: [], variableChanges: sent.variableChanges },
    agreed: {},
  };
  await using app = await openPanel(
    { draft: sent, batch: batchOf({ _tag: "checking" }, fields), ...rebuilt(rebuiltHere(3)) },
    { on: threadWithHistory("late-sizes-" + expression, 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const read = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => read.resolve() };
  app.cad.holdDrafts(read.promise);
  await act(() => app.cad.set({ draft: sizeDraft(4, "48 mm"), ...rebuilt(rebuiltHere(4)) }));
  await expect.poll(() => app.asked.at(-1), SLOW).toMatchObject({ draftRevision: 4 });
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  expect(live.size).toBeUndefined();
  await act(() => read.resolve());
  await expect.poll(() => live.size).toBe("48 mm");
  const count = app.asked.length;
  await act(() =>
    app.cad.set({
      batch: batchOf({ _tag: "merged", ...merge }, { ...fields, finishing: "updating" }),
    }),
  );
  await act(() =>
    app.cad.set({
      draft: { ...sizeDraft(5, expression, MOVED), historySince: 5 },
      shapeModelId: "synced",
      ...rebuilt(withoutPreview(5, { referencePending: true })),
    }),
  );
  if (expression === "48 mm") {
    await expect.element(button("Measure")).toBeDisabled();
    expect(app.model()).toBe("local");
    expect(app.asked.slice(count)).toEqual([]);
  } else {
    await expect.poll(app.model, SLOW).toBe("synced");
  }
});

const partialSize = (revision: number, doubtful = ["Belt", "Gear"]) =>
  withoutPreview(revision, {
    partly: {
      modelId: "partial-" + revision,
      features: [],
      made: [{ partId: "plate", name: "Plate" }],
      doubtful: doubtful.map((name) => ({ partId: name, name })),
      leftOut: [],
    },
  });

// The previous frame can still be visible before the copy status, during the next
// rebuild and while the viewer reads its file. A real warning must return afterwards.
it.each([false, true])("keeps the header quiet during a new size, sending %s", async (sending) => {
  const sent = sizeDraft(3, "60 mm");
  const previous = partialSize(3);
  const batch = batchOf(
    { _tag: "checking" },
    { plan: { ...ready.plan, operations: [], variableChanges: sent.variableChanges }, agreed: {} },
  );
  await using app = await openPanel(
    {
      draft: sent,
      batch: sending ? batch : null,
      rebuild: {
        result: previous,
        rebuilding: null,
        preview: { _tag: "building", draftRevision: 3 },
      },
    },
    { on: threadWithHistory("header-size-" + sending, 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const quiet = () => {
    expect.soft(label.element().textContent).toBe("Local only");
    expect.soft(isSeen(label)).toBe(false);
  };
  quiet();
  if (sending) await act(() => app.cad.set(rebuilt(previous, 4)));
  quiet();
  await act(() => app.cad.set({ draft: sizeDraft(4, "48 mm") }));
  quiet();
  const read = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => read.resolve() };
  app.waiting.of = ["local"];
  app.waiting.for = read.promise;
  await act(() => app.cad.set(rebuilt(partialSize(4))));
  await expect.poll(() => app.asked.at(-1), SLOW).toMatchObject({ draftRevision: 4 });
  quiet();
  read.resolve();
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  if (sending) {
    quiet();
    await act(() => app.cad.set({ batch: null }));
  }
  await expect.element(label).toHaveTextContent("Local only2 parts may be out of date");
  expect(isSeen(label)).toBe(true);
});

it("keeps the warning on a settled size while switching to Main", async () => {
  await using app = await openPanel({ draft: sizeDraft(3, "60 mm"), ...rebuilt(partialSize(3)) });
  await expect.poll(app.model, SLOW).toBe("local");
  const read = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => read.resolve() };
  app.waiting.for = read.promise;
  await main.click();
  await expect.poll(() => app.asked.at(-1)?._tag, SLOW).toBe("synced");
  expect(app.model()).toBe("local");
  expect(label.element().textContent).toBe("Local only2 parts may be out of date");
  read.resolve();
  await expect.poll(app.model, SLOW).toBe("synced");
});

it("keeps the header quiet from the receipt through a new size and its rebase", async () => {
  const sent = sizeDraft(3, "60 mm");
  const fields = {
    plan: { ...ready.plan, operations: [], variableChanges: sent.variableChanges },
    agreed: {},
  };
  await using app = await openPanel(
    { draft: sent, batch: batchOf({ _tag: "checking" }, fields), ...rebuilt(partialSize(3)) },
    { on: threadWithHistory("header-size-receipt", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const quiet = (step: string) => {
    expect.soft(label.element().textContent, step).toBe("Local only");
  };
  const receipt = batchOf({ _tag: "merged", ...merge }, { ...fields, finishing: "updating" });
  await act(() => app.cad.set({ batch: receipt }));
  quiet("refreshing after Send");
  await act(() => app.cad.set({ draft: sizeDraft(4, "42 mm") }));
  quiet("waiting for the new size rebuild");
  const read = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => read.resolve() };
  app.waiting.of = ["local"];
  app.waiting.for = read.promise;
  await act(() => app.cad.set(rebuilt(partialSize(4))));
  await expect.poll(() => app.asked.at(-1), SLOW).toMatchObject({ draftRevision: 4 });
  quiet("loading the new size");
  read.resolve();
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await act(() =>
    app.cad.set({
      batch: batchOf({ _tag: "merged", ...merge }, fields),
      draft: { ...sizeDraft(5, "42 mm", MOVED), historySince: 5 },
      shapeStoredAt: null,
      ...rebuilt(null),
    }),
  );
  quiet("same size on the new base before rebuilding");
  await act(() => app.cad.set(rebuilt(withoutPreview(5, { referencePending: true }))));
  quiet("same size while waiting for the new base file");
  // The old file is still the only drawing. Its doubts remain, but it shows 42.
  await act(() => app.cad.set(rebuilt(withoutPreview(5))));
  expect.soft(label.element().textContent).toBe("Local only2 parts may be out of date");
  await act(() => app.cad.set(rebuilt(partialSize(5, ["Belt"]))));
  await expect.element(label, SLOW).toHaveTextContent("Local only1 part may be out of date");
});

it.each([
  "sent",
  "edited during Send",
  "immediate Undo",
  "withdrawn",
  "another Main",
  "edit before draw",
  "edit during download",
  "Undo during download",
])("keeps only our size picture while Main has no model, %s", async (mode) => {
  const sent = sizeDraft(3, "60 mm");
  const plan = { ...ready.plan, operations: [], variableChanges: sent.variableChanges };
  const fields = { plan, agreed: {} };
  await using app = await openPanel({ draft: sent, ...rebuilt(rebuiltHere(3)) });
  await expect.poll(app.model, SLOW).toBe("local");
  await act(() => app.cad.set({ batch: batchOf({ _tag: "checking" }, fields) }));
  const edited = mode !== "sent" && mode !== "another Main";
  const result = rebuiltHere(edited ? 4 : 3);
  if (edited) {
    await act(() => app.cad.set({ draft: sizeDraft(4, "48 mm"), ...rebuilt(result) }));
    await expect.poll(() => app.asked.at(-1), SLOW).toMatchObject({ draftRevision: 4 });
    await expect.element(button("Measure"), SLOW).toBeEnabled();
  }
  const count = app.asked.length;
  // Onshape confirms the write before the branch file exists. The copy drops
  // both files, publishes the new version and only then adopts the exact file.
  const batch = batchOf({ _tag: "merged", ...merge }, { ...fields, finishing: "updating" });
  await act(() => app.cad.set({ batch }));
  app.replaced.add(result.modelId!);
  app.synced.isThere = false;
  const version = mode === "another Main" ? ready.checkedBranch! : MOVED;
  await act(() =>
    app.cad.set({
      draft: edited ? sizeDraft(5, "48 mm", version) : draftOf([], 4, version),
      ...rebuilt(null),
      syncing: true,
      readingShapeOnly: true,
      shapeStoredAt: null,
    }),
  );
  if (mode === "another Main") {
    await expect
      .poll(() => app.asked.at(-1), SLOW)
      .toMatchObject({
        _tag: "synced",
        base: { microversionId: version },
      });
    return;
  }
  if (edited) await expect.element(row).toBeVisible();
  else await expect.element(row).not.toBeInTheDocument();
  expect(app.asked.slice(count)).toEqual([]);
  expect(app.model()).toBe("local");
  await expect.element(button("Measure")).toBeDisabled();
  if (mode === "edit during download" || mode === "Undo during download") {
    const pending = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => pending.resolve() };
    app.waiting.of = ["local"];
    app.waiting.for = pending.promise;
    const source = sizeDraft(5, "48 mm", MOVED).manifest!.source;
    await act(() =>
      app.cad.set({
        rebuild: { rebuilding: 5, result: null, partPicture: studioPicture(source, 5, "loading") },
      }),
    );
    await expect.poll(() => app.asked.at(-1), SLOW).toMatchObject({ modelId: "loading" });
    await act(() =>
      app.cad.set(
        mode === "Undo during download"
          ? { draft: draftOf([], 6, MOVED), ...rebuilt(null) }
          : { draft: sizeDraft(6, "36 mm", MOVED), ...rebuilt(null, 6) },
      ),
    );
    expect(app.asked.slice(count)).toMatchObject([{ _tag: "local", modelId: "loading" }]);
    expect(app.model()).toBe("local");
    pending.resolve();
    await expect.element(button("Measure")).toBeDisabled();
    expect(app.asked.slice(count)).toHaveLength(1);
    if (mode === "edit during download") {
      await act(() => app.cad.set(rebuilt(rebuiltHere(6))));
      await expect.poll(() => app.asked.at(-1), SLOW).toMatchObject({ draftRevision: 6 });
      await expect.element(button("Measure")).toBeEnabled();
    } else {
      app.synced.isThere = true;
      await act(() =>
        app.cad.set({ shapeStoredAt: "2026-03-18T09:00:00.000Z", shapeModelId: "synced" }),
      );
      await expect.poll(app.model, SLOW).toBe("synced");
    }
    expect(app.asked.slice(count)).toHaveLength(2);
    return;
  }
  if (mode === "immediate Undo") {
    await act(() => app.cad.set({ draft: draftOf([], 6, MOVED), ...rebuilt(null) }));
    await expect.element(row).not.toBeInTheDocument();
    expect(app.asked.slice(count)).toEqual([]);
    expect(app.model()).toBe("local");
  }
  const download = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => download.resolve() };
  app.waiting.for = download.promise;
  app.synced.isThere = true;
  await act(() =>
    app.cad.set({
      shapeStoredAt: "2026-03-18T09:00:00.000Z",
      shapeModelId: "synced",
      syncing: false,
      readingShapeOnly: false,
    }),
  );
  if (mode === "withdrawn") {
    await act(() => app.cad.set(rebuilt(withoutPreview(5, { referencePending: true }))));
    expect(app.asked.slice(count)).toEqual([]);
    await act(() => app.cad.set(rebuilt(withoutPreview(5))));
  }
  if (mode === "edited during Send" || mode === "edit before draw") {
    const revision = mode === "edit before draw" ? 6 : 5;
    if (revision === 6) {
      await act(() => app.cad.set({ draft: sizeDraft(6, "36 mm", MOVED), ...rebuilt(null, 6) }));
      expect(app.asked.slice(count)).toEqual([]);
      expect(app.model()).toBe("local");
      await expect.element(button("Measure")).toBeDisabled();
    }
    await act(() => app.cad.set(rebuilt(rebuiltHere(revision))));
    await expect.poll(() => app.asked.at(-1), SLOW).toMatchObject({ draftRevision: revision });
    expect(app.asked.slice(count).some(({ _tag }) => _tag === "synced")).toBe(false);
    return;
  }
  await expect.poll(() => app.asked.at(-1)?._tag, SLOW).toBe("synced");
  expect(app.model()).toBe("local");
  download.resolve();
  await expect.poll(app.model, SLOW).toBe("synced");
  expect(app.asked.slice(count)).toHaveLength(1);
});

const studioPicture = (source: typeof ready.plan.source, revision: number, modelId: string) => ({
  source,
  result: withoutPreview(revision, {
    partly: { modelId, features: [], made: [], doubtful: [], leftOut: [], level: "probable" },
  }),
});

it.each([
  { shown: 60, next: 48, hasMain: false, step: "download" },
  { shown: 48, next: 36, hasMain: false, step: "download" },
  { shown: 48, next: 36, hasMain: true, step: "download" },
  { shown: 48, next: 36, hasMain: false, step: "swap" },
  { shown: 48, next: 36, hasMain: false, step: "before clear" },
  { shown: 48, next: 36, hasMain: true, step: "before clear" },
  { shown: 48, next: 36, hasMain: false, step: "after clear" },
  { shown: 48, next: 36, hasMain: true, step: "after clear" },
  { shown: 48, next: 36, hasMain: true, step: "swap" },
])(
  "keeps a local drawing when the receipt interrupts the $next $step from $shown, Main ready $hasMain",
  async ({ shown, next, hasMain, step }) => {
    const { Model } = cadPanelSlots;
    using _slot = { [Symbol.dispose]: () => void Object.assign(cadPanelSlots, { Model }) };
    const live: { viewer?: CadViewer; revision?: number } = {};
    Object.assign(cadPanelSlots, {
      Model: (props: CadModelSlotProps) => (
        <Model {...props}>
          {(phase, viewer, facts, ...rest) => {
            if (viewer && facts?.source._tag === "local") {
              live.viewer = viewer;
              live.revision = facts.source.draftRevision;
            }
            return props.children(phase, viewer, facts, ...rest);
          }}
        </Model>
      ),
    });
    const sent = sizeDraft(3, "60 mm");
    const fields = {
      plan: { ...ready.plan, operations: [], variableChanges: sent.variableChanges },
      agreed: {},
    };
    await using app = await openPanel(
      { draft: sent, ...rebuilt(rebuiltHere(3)) },
      { on: threadWithHistory("receipt-" + step + shown + "-" + hasMain, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    await act(() => app.cad.set({ batch: batchOf({ _tag: "checking" }, fields) }));
    if (shown === 48) {
      await act(() => app.cad.set({ draft: sizeDraft(4, "48 mm"), ...rebuilt(rebuiltHere(4)) }));
      await expect.poll(() => app.asked.at(-1), SLOW).toMatchObject({ draftRevision: 4 });
      await expect.element(button("Measure"), SLOW).toBeEnabled();
    }
    const revision = shown === 60 ? 4 : 5;
    const pending = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => pending.resolve() };
    await expect.poll(() => live.revision, SLOW).toBe(revision - 1);
    const viewer = live.viewer!;
    const show = viewer.show.bind(viewer);
    using swap = vi.spyOn(viewer, "show");
    if (step !== "download") {
      swap.mockImplementationOnce(async (...args) => {
        await pending.promise;
        return show(...args);
      });
    } else {
      app.waiting.of = ["local"];
      app.waiting.for = pending.promise;
    }
    await act(() =>
      app.cad.set({
        draft: sizeDraft(revision, next + " mm"),
        ...rebuilt(rebuiltHere(revision)),
      }),
    );
    await expect.poll(() => app.asked.at(-1), SLOW).toMatchObject({ draftRevision: revision });
    if (step !== "download") await expect.poll(() => swap.mock.calls.length, SLOW).toBe(1);
    const count = app.asked.length;
    app.replaced.add(rebuiltHere(revision - 1).modelId!);
    app.synced.isThere = hasMain;
    await act(() =>
      app.cad.set({
        batch: batchOf({ _tag: "merged", ...merge }, { ...fields, finishing: "updating" }),
      }),
    );
    const history = Promise.withResolvers<void>();
    using _read = { [Symbol.dispose]: () => history.resolve() };
    if (step === "after clear") app.cad.holdDrafts(history.promise);
    await act(() =>
      app.cad.set({
        draft: { ...sizeDraft(revision + 1, next + " mm", MOVED), historySince: revision + 1 },
        ...((step === "download" || step === "swap") && rebuilt(null, revision + 1)),
        shapeStoredAt: hasMain ? "2026-03-18T09:00:00.000Z" : null,
        ...(hasMain && { shapeModelId: "synced" }),
      }),
    );
    if (step === "before clear") {
      pending.resolve();
      await expect.poll(() => live.revision, SLOW).toBe(revision);
    }
    if (step === "before clear" || step === "after clear")
      await act(() => app.cad.set(rebuilt(null, revision + 1)));
    expect(app.asked.slice(count)).toEqual([]);
    expect(app.model()).toBe("local");
    pending.resolve();
    if (step !== "download") {
      await expect.poll(() => live.revision, SLOW).toBe(revision);
      expect(app.model()).toBe("local");
      expect(app.asked.slice(count)).toEqual([]);
    }
    await act(() => history.resolve());
    await expect.element(button("Measure")).toBeDisabled();
    await act(() => app.cad.set(rebuilt(rebuiltHere(revision + 1))));
    await expect.poll(() => app.asked.at(-1), SLOW).toMatchObject({ draftRevision: revision + 1 });
    await expect.element(button("Measure")).toBeEnabled();
    expect(app.asked.slice(count)).toHaveLength(1);
  },
);

it("keeps downloading the new base size through a later feature edit", async () => {
  const sent = sizeDraft(3, "60 mm");
  const fields = {
    plan: { ...ready.plan, operations: [], variableChanges: sent.variableChanges },
    agreed: {},
  };
  await using app = await openPanel(
    {
      draft: sizeDraft(4, "48 mm"),
      ...rebuilt(rebuiltHere(4)),
      batch: batchOf({ _tag: "checking" }, fields),
    },
    { on: threadWithHistory("feature-after-size", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const count = app.asked.length;
  const pending = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => pending.resolve() };
  app.waiting.of = ["local"];
  app.waiting.for = pending.promise;
  await act(() =>
    app.cad.set({
      batch: batchOf({ _tag: "merged", ...merge }, { ...fields, finishing: "updating" }),
    }),
  );
  const moved = { ...sizeDraft(6, "48 mm", MOVED), historySince: 5 };
  const size = rebuiltHere(6);
  await act(() =>
    app.cad.set({
      draft: moved,
      ...rebuilt(size),
      shapeStoredAt: "2026-03-18T09:00:00.000Z",
      shapeModelId: "synced",
    }),
  );
  await expect.poll(() => app.asked.at(-1), SLOW).toMatchObject({ draftRevision: 6 });
  await act(() =>
    app.cad.set({ draft: { ...moved, revision: 7, operations: CHANGES }, ...rebuilt(size, 7) }),
  );
  expect(app.asked.slice(count)).toMatchObject([{ draftRevision: 6 }]);
  expect(app.model()).toBe("local");
  pending.resolve();
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await act(() => app.cad.set(rebuilt(rebuiltHere(7))));
  await expect
    .poll(() => app.asked.slice(count), SLOW)
    .toMatchObject([{ draftRevision: 6 }, { draftRevision: 7 }]);
});

it("blocks picks and measurements on a temporary body until the real drawing arrives", async () => {
  const partly = {
    bodyPreview: true as const,
    modelId: "temporary",
    made: [{ name: "Plate", partId: "local:plate:0" }],
    doubtful: [],
    leftOut: [],
    features: [],
  };
  await using app = await openPanel(
    { draft, ...rebuilt(withoutPreview(3, { partly }), 3) },
    { on: threadWithHistory("temporary-body", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  expect(button("Measure").element()).toBeDisabled();
  expect(button("Section").element()).toBeDisabled();
  expect(button("Circle an area to ask about").element()).toBeDisabled();
  await act(() => app.cad.set(rebuilt(rebuiltHere(3))));
  await expect.element(button("Measure")).toBeEnabled();
  await expect.element(button("Circle an area to ask about")).toBeEnabled();
});

it("keeps measurement off while Circle holds a provisional size through worker updates", async () => {
  const first = sizeDraft(5, "42 mm", MOVED);
  const source = first.manifest!.source;
  const state = { rebuilding: 5, result: null, partPicture: studioPicture(source, 5, "first") };
  await using app = await openPanel(
    { draft: first, rebuild: state },
    { on: threadWithHistory("held-size", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  await button("Circle an area to ask about").click();
  await act(() => app.cad.set({ rebuild: { ...structuredClone(state), rebuilding: null } }));
  expect(button("Measure").element()).toBeDisabled();
  await act(() => app.cad.set({ draft: sizeDraft(6, "36 mm", MOVED), ...rebuilt(null, 6) }));
  expect(button("Measure").element()).toBeDisabled();
  expect(button("Section").element()).toBeDisabled();
});

it("keeps the previous size if the next worker cannot draw before Main arrives", async () => {
  const first = sizeDraft(5, "42 mm", MOVED);
  const partPicture = studioPicture(first.manifest!.source, 5, "first");
  await using app = await openPanel(
    { draft: first, shapeStoredAt: null, rebuild: { rebuilding: null, result: null, partPicture } },
    { on: threadWithHistory("missing-next-size", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const count = app.asked.length;
  app.synced.isThere = false;
  await act(() =>
    app.cad.set({
      draft: sizeDraft(6, "36 mm", MOVED),
      ...rebuilt(withoutPreview(6, { referencePending: true })),
    }),
  );
  expect(app.asked.slice(count)).toEqual([]);
  expect(app.model()).toBe("local");
  app.synced.isThere = true;
  await act(() =>
    app.cad.set({ shapeStoredAt: "2026-03-18T09:00:00.000Z", shapeModelId: "synced" }),
  );
  await expect.poll(app.model, SLOW).toBe("synced");
});

it.each([false, true])(
  "keeps a previous size through another edit and Undo, Main ready %s",
  async (ready) => {
    const first = sizeDraft(5, "42 mm", MOVED);
    const source = first.manifest!.source;
    const partPicture = studioPicture(source, 5, "first");
    const appState = { rebuilding: null, result: null, partPicture };
    await using app = await openPanel(
      {
        draft: first,
        shapeStoredAt: ready ? "2026-03-18T09:00:00.000Z" : null,
        rebuild: appState,
      },
      { on: threadWithHistory("second-size-" + ready, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    const count = app.asked.length;
    app.synced.isThere = ready;
    await act(() => app.cad.set({ draft: sizeDraft(6, "36 mm", MOVED) }));
    await act(() => app.cad.set(rebuilt(null, 6)));
    expect(app.asked.slice(count)).toEqual([]);
    expect(app.model()).toBe("local");
    await act(() =>
      app.cad.set({ rebuild: { ...appState, partPicture: studioPicture(source, 6, "second") } }),
    );
    await expect.poll(() => app.asked.at(-1)).toMatchObject({ modelId: "second" });
    await expect.element(now).toHaveAttribute("aria-pressed", "true");
    await expect.element(button("Measure")).toBeDisabled();
    await act(() => app.cad.set({ draft: draftOf([], 7, MOVED), ...rebuilt(null) }));
    if (!ready) {
      await expect.element(row).not.toBeInTheDocument();
      expect(app.asked.slice(count).map((source) => source._tag)).toEqual(["local"]);
      expect(app.model()).toBe("local");
      app.synced.isThere = true;
      await act(() =>
        app.cad.set({ shapeStoredAt: "2026-03-18T09:00:00.000Z", shapeModelId: "synced" }),
      );
    }
    await expect.poll(app.model, SLOW).toBe("synced");
  },
);

it("shows only the retained studio picture of the new size, then gives way to its exact preview", async () => {
  const changed = sizeDraft(5, "42 mm", MOVED);
  const source = changed.manifest!.source;
  const partPicture = studioPicture(source, 5, "early");
  const result = withoutPreview(5, { referencePending: true });
  const state = { rebuilding: null, result };
  await using app = await openPanel(
    {
      draft: changed,
      rebuild: { ...state, partPicture: { ...partPicture, source: ready.plan.source } },
    },
    { on: threadWithHistory("retained-studio", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("synced");
  await act(() => app.cad.set({ rebuild: { ...state, partPicture } }));
  await expect.poll(app.model, SLOW).toBe("local");
  expect(app.asked.at(-1)).toMatchObject({ modelId: "early", draftRevision: 5 });
  await expect.element(button("Measure")).toBeDisabled();
  await expect
    .element(page.getByText("No preview of changes for this part"))
    .not.toBeInTheDocument();
  const preview = {
    _tag: "ready",
    draftRevision: 5,
    batchId: ready.batchId,
    modelId: "batch",
    featureIds: {},
  } as const;
  await act(() => app.cad.set({ rebuild: { ...state, partPicture, preview } }));
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect.element(button("Measure")).toBeEnabled();
  await act(() => app.cad.set({ draft: draftOf([], 6, MOVED) }));
  await expect.poll(app.model, SLOW).toBe("synced");
});

it("keeps a selected exact preview through checking and a slower Main download", async () => {
  const result = rebuiltHere(3, "bolts");
  const preview = {
    _tag: "ready",
    draftRevision: 3,
    batchId: ready.batchId,
    modelId: "batch",
    featureIds: {},
  } as const;
  await using app = await openPanel({
    draft,
    rebuild: { result, rebuilding: null, preview },
  });
  // A cached picture can have the right color before the viewer is live.
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await expect.poll(app.model, SLOW).toBe("batch");
  await row.getByRole("button", { name: "Now, from Onshape" }).click();
  await act(() =>
    app.cad.set({
      batch: batchOf({ _tag: "checking" }, { checkedBranch: null }),
      ...rebuilt(result),
    }),
  );
  await expect.element(page.getByText("Onshape preview")).toBeInTheDocument();
  expect(app.model()).toBe("batch");
  const merged = batchOf(
    { _tag: "merged", mergedInto: SYNCED, microversionId: MOVED, unchecked: false },
    { agreed: {}, finishing: "updating", hasBranchShape: true, checkedModelId: "batch" },
  );
  await act(() => app.cad.set({ batch: merged, ...rebuilt(null) }));
  await expect.element(label).toHaveTextContent("Onshape Main");
  const download = Promise.withResolvers<void>();
  app.waiting.for = download.promise;
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4, MOVED), shapeModelId: "synced" }));
  await expect.poll(() => app.asked.at(-1)?._tag, SLOW).toBe("synced");
  expect(app.model()).toBe("batch");
  await expect.element(label).toHaveTextContent("Onshape MainWithout your latest changes");
  download.resolve();
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(label).toHaveTextContent("Onshape MainWithout your latest changes");
});

it.each([false, true])(
  "keeps a reopened preview through Send after Undo, late partial rebuild %s",
  async (partial) => {
    const shared = (revision: number, expression: string) => ({
      ...draftOf([], revision),
      variableChanges: [
        { elementId: OnshapeElementId.make("8".repeat(24)), name: "width", expression },
      ],
    });
    // Dismissing a receipt persists across visits to this thread.
    const batchId = CadBatchId.make(`reopened-preview-${partial}`);
    const preview = {
      _tag: "ready",
      draftRevision: 3,
      batchId,
      modelId: "batch",
      featureIds: {},
    } as const;
    await using app = await openPanel({
      draft: shared(3, "90 mm"),
      rebuild: { result: rebuiltHere(3, "bolts"), rebuilding: null, preview },
    });
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    await expect.poll(app.model, SLOW).toBe("batch");
    await app.goTo(stuckThread);
    const download = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => download.resolve() };
    app.waiting.for = download.promise;
    app.waiting.of = ["batch"];
    await app.goTo(thread);
    const still = page.getByText("Loading the model. This is your last view of it.");
    await expect.element(still, SLOW).toBeVisible();
    await row.getByRole("button", { name: "Now, from Onshape" }).click();
    const count = app.asked.length;
    const restored = shared(5, "90 mm");
    await act(() => app.cad.set({ draft: shared(4, "100 mm"), ...rebuilt(null, 4) }));
    await act(() => app.cad.set({ draft: restored, ...rebuilt(null, 5) }));
    const plan = {
      ...ready.plan,
      operations: [],
      draftRevision: 5,
      variableChanges: restored.variableChanges,
    };
    await act(() =>
      app.cad.set({
        batch: batchOf({ _tag: "checking" }, { batchId, plan, agreed: {}, checkedBranch: null }),
      }),
    );
    if (partial) {
      await act(() => app.cad.set(rebuilt(rebuiltHere(5, "bolts"))));
      expect(app.model()).toBe("batch");
    }
    const checked = { batchId, plan, agreed: {}, checkedModelId: "batch" };
    await act(() => app.cad.set({ batch: batchOf({ _tag: "merging" }, checked) }));
    expect(app.model()).toBe("batch");
    const merged = batchOf(
      { _tag: "merged", mergedInto: SYNCED, microversionId: MOVED, unchecked: false },
      { ...checked, hasBranchShape: true, finishing: "updating" },
    );
    await act(() => app.cad.set({ batch: merged, ...rebuilt(null) }));
    await expect.element(label).toHaveTextContent("Onshape Main");
    // The receipt replaces the loading message, while the saved picture stays in place.
    await expect.element(button("In Onshape")).toBeVisible();
    await expect.element(still).not.toBeInTheDocument();
    expect(app.model()).toBe("batch");
    download.resolve();
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    expect(app.model()).toBe("batch");
    expect(app.asked.slice(count).some(({ _tag }) => _tag === "synced")).toBe(false);
    await act(() => app.cad.set({ draft: draftOf([], 6, MOVED), shapeModelId: "synced" }));
    await expect.poll(app.model, SLOW).toBe("synced");
  },
);

it.each([380, 760])(
  "keeps model tools still from first edit through Send at %i px",
  async (width) => {
    await using app = await openPanel(
      { draft: draftOf([], 2), ...rebuilt(rebuiltHere(2)) },
      { width },
    );
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(row).not.toBeInTheDocument();
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    const tools = page.getByRole("toolbar", { name: "Model tools" });
    const positions = () =>
      [tools, button("Select"), button("Measure"), button("Undo")].map((item) =>
        item.element().getBoundingClientRect().toJSON(),
      );
    const before = positions();
    await act(() => app.cad.set({ draft, ...rebuilt(rebuiltHere(3)) }));
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(row).toBeVisible();
    expect(positions()).toEqual(before);
    await act(() => app.cad.set({ batch: batchOf({ _tag: "checking" }, { agreed: {} }) }));
    await expect
      .element(page.getByRole("region", { name: "Send to Onshape and merge" }))
      .toBeVisible();
    expect(positions()).toEqual(before);
    await act(() =>
      app.cad.set({
        batch: batchOf({ _tag: "merged", ...merge }, { agreed: {}, finishing: "updating" }),
      }),
    );
    await expect.element(button("In Onshape")).toBeVisible();
    expect(positions()).toEqual(before);
    await act(() =>
      app.cad.set({
        draft: draftOf([], 4, MOVED),
        batch: null,
        ...rebuilt(null),
        shapeModelId: "synced",
      }),
    );
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(row).not.toBeInTheDocument();
    expect(positions()).toEqual(before);
  },
);

it.each([380, 760])("keeps Send actions anchored as notices change at %i px", async (width) => {
  await using app = await openPanel(
    { draft, ...rebuilt(rebuiltHere(3)) },
    { width, on: threadWithHistory(`send-actions-${width}`, 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const sending = batchOf(
    { _tag: "applying", appliedOperations: 0 },
    { agreed: {}, branchWorkspaceId: null },
  );
  // Cross a minute on the click, then keep the four-second receipt open through the screenshots.
  using _timers = fakeTimers({ now: Date.parse(sending.createdAt) + 59_000 });
  await act(() => app.cad.set({ batch: sending }));
  const stop = button("Stop");
  const next = button("Send to Onshape and merge");
  const receipt = button("In Onshape");
  const warning = page.getByRole("status").filter({ hasText: "3 features cannot be shown here" });
  const close = warning.getByRole("button", { name: "Close" });
  const bounds = (control: typeof stop) => {
    const node = control.element();
    const { x, y, width, height } = node.getBoundingClientRect();
    expect(node.contains(document.elementFromPoint(x + width / 2, y + height / 2))).toBe(true);
    return { x, y, width, height };
  };
  const shot = (step: string) =>
    app.panel.screenshot({ path: `__screenshots__/cad-panel/send-actions-${width}-${step}.png` });
  await expect.element(stop).toBeEnabled();
  await document.fonts.ready;
  const initial = bounds(stop);
  await shot("sending");
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4), ...rebuilt(rebuiltHere(4, "bolts")) }));
  await expect.element(next).toBeEnabled();
  await expect.element(close).toBeEnabled();
  await expect.element(page.getByText("59s", { exact: true })).toBeVisible();
  let previousY: number | undefined;
  await expect
    .poll(() => {
      const { y } = bounds(close);
      const stable = y === previousY;
      previousY = y;
      return stable;
    })
    .toBe(true);
  const dismiss = bounds(close);
  expect(bounds(stop)).toEqual(initial);
  const queued = bounds(next);
  expect(dismiss.y + dismiss.height).toBeLessThan(queued.y);
  await shot("newer");
  // Reject the next Send while the warning about the current drawing is still open.
  app.cad.refuse(new CadRequestError({ reason: "storage-failed" }));
  await act(() => vi.advanceTimersByTime(1000));
  await next.click();
  const failure = page.getByRole("alert").filter({ hasText: "Could not send." });
  await expect.element(failure).toBeVisible();
  await expect.element(next).toBeEnabled();
  await expect.element(page.getByText("1m 0s", { exact: true })).toBeVisible();
  await shot("refused");
  const error = bounds(failure);
  expect(error.y + error.height).toBeLessThan(dismiss.y);
  expect(bounds(close)).toEqual(dismiss);
  expect(bounds(stop)).toEqual(initial);
  expect(bounds(next)).toEqual(queued);
  app.cad.refuse(null);
  await act(() =>
    app.cad.set({ batch: { ...sending, state: { _tag: "checking" } }, ...rebuilt(rebuiltHere(4)) }),
  );
  expect(bounds(stop)).toEqual(initial);
  expect(bounds(next)).toEqual(queued);
  await shot("checking");
  await act(() => app.cad.set({ batch: { ...sending, state: { _tag: "merging" } } }));
  expect(bounds(next)).toEqual(queued);
  const sent = batchOf(
    { _tag: "merged", ...merge },
    { agreed: {}, finishing: "updating", canQueue: true },
  );
  await act(() => app.cad.set({ batch: sent }));
  await expect.element(receipt).toBeEnabled();
  expect(bounds(next)).toEqual(queued);
  const landed = bounds(receipt);
  await shot("receipt");
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 5), ...rebuilt(rebuiltHere(5, "bolts")) }));
  await expect.element(close).toBeEnabled();
  expect(bounds(close)).toEqual(dismiss);
  expect(bounds(receipt)).toEqual(landed);
  expect(bounds(next)).toEqual(queued);
  await shot("next");
  await close.click();
  await expect.element(close).not.toBeInTheDocument();
  expect(bounds(receipt)).toEqual(landed);
  expect(bounds(next)).toEqual(queued);
  await act(() => vi.advanceTimersByTime(4000));
  await expect.element(receipt).not.toBeInTheDocument();
  expect(bounds(next)).toEqual(queued);
});

it.each([380, 760])("keeps the part still under bottom notices at %i px", async (width) => {
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(3)) }, { width });
  await expect.poll(app.model, SLOW).toBe("local");
  await button("5 features").click();
  await button(/^Plate (?!outline)/).click();
  const depth = page.getByRole("textbox", { name: /^Plate Depth/ }).first();
  await expect.element(depth).toBeVisible();
  await expect.element(button("Measure"), SLOW).toBeVisible();
  const measure = () =>
    [
      app.panel.element().querySelector("[data-cad-frame]")!,
      app.panel.element().querySelector("canvas:not([aria-hidden])")!,
      depth.element(),
      button("Hide shapes").element(),
      button("Measure").element(),
      page.getByTestId("composer-editor").element(),
    ].map((node) => node.getBoundingClientRect().toJSON());
  await document.fonts.ready;
  const before = measure();
  const check = () => {
    expect(measure()).toEqual(before);
    const box = app.panel.element().querySelector("[data-cad-status]")!.getBoundingClientRect();
    expect(box.top).toBeGreaterThan(depth.element().getBoundingClientRect().bottom);
    expect(box.bottom).toBeLessThan(row.element().getBoundingClientRect().top);
  };
  const shot = (state: string) =>
    app.panel.screenshot({ path: `__screenshots__/cad-panel/steady-part-${width}-${state}.png` });
  await shot("idle");
  const live = app.panel.element().querySelector("[data-cad-status] [role=status]")!;
  expect(live.checkVisibility()).toBe(true);
  await act(() => app.cad.set(rebuilt(rebuiltHere(3, "bolts"))));
  await expect.element(page.getByText("3 features cannot be shown here")).toBeVisible();
  await expect.element(button("Measure"), SLOW).toBeVisible();
  expect(live.textContent).toContain("3 features cannot be shown here");
  await shot("warning");
  check();
  const warning = page.getByText("3 features cannot be shown here");
  const close = page
    .getByRole("status")
    .filter({ hasText: "3 features cannot be shown here" })
    .getByRole("button", { name: "Close" });
  await close.click();
  await expect.element(warning).not.toBeInTheDocument();
  expect(measure()).toEqual(before);
  await button("3 features not shown").click();
  await expect.element(warning).toBeVisible();
  check();
  await close.click();
  await now.click();
  await expect.element(warning).toBeVisible();
  check();
  await close.click();
  const build = { result: withoutPreview(3), rebuilding: null };
  await act(() =>
    app.cad.set({
      rebuild: { ...build, preview: { _tag: "unavailable", draftRevision: 3, reason: "offline" } },
    }),
  );
  await expect.element(page.getByText(/cannot reach Onshape/)).toBeVisible();
  await expect.element(button("Measure"), SLOW).toBeVisible();
  expect(live.querySelector("button")).toBeNull();
  await shot("offline");
  check();
  await act(() =>
    app.cad.set({
      rebuild: { ...build, preview: { _tag: "failed", draftRevision: 3, problems: [problem()] } },
    }),
  );
  await expect.element(app.panel.getByText(/The edge this fillet used/)).toBeVisible();
  check();
  await act(() =>
    app.cad.set({ rebuild: { ...build, preview: { _tag: "building", draftRevision: 3 } } }),
  );
  await expect.element(page.getByText(/Exact shape is coming/).first()).toBeVisible();
  check();
  const sending = batchOf(
    { _tag: "applying", appliedOperations: 0 },
    {
      agreed: {},
      isUnseen: true,
      checkedBranch: null,
      branchWorkspaceId: null,
    },
  );
  await act(() => app.cad.set({ batch: sending, ...rebuilt(rebuiltHere(3)) }));
  const progress = page.getByRole("region", { name: "Send to Onshape and merge" });
  await expect.element(progress).toBeVisible();
  await expect.element(button("Measure"), SLOW).toBeVisible();
  await expect.element(progress.getByRole("button", { name: "Stop" })).toBeVisible();
  await expect.element(row.getByText("Sending", { exact: true })).not.toBeInTheDocument();
  check();
  const sent = batchOf({ _tag: "merged", ...merge }, { agreed: {}, finishing: "updating" });
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4) }));
  await expect.element(progress.getByText(/Your draft has newer changes/)).toBeVisible();
  await shot("newer");
  check();
  // A Send only covers the revision that went to Onshape. A later edit can still fail.
  await act(() =>
    app.cad.set({
      rebuild: {
        result: rebuiltHere(4),
        rebuilding: null,
        preview: { _tag: "failed", draftRevision: 4, problems: [problem()] },
      },
    }),
  );
  expect(live.textContent).toContain("The edge this fillet used");
  await act(() => app.cad.set(rebuilt(rebuiltHere(4))));
  await expect.element(button("Measure"), SLOW).toBeVisible();
  for (const step of ["checking", "merging"] as const) {
    await act(() => app.cad.set({ batch: { ...sending, state: { _tag: step } } }));
    expect(row.element().textContent).toContain("Sending");
    await expect.element(row.getByText("Not sent")).not.toBeInTheDocument();
    check();
  }
  await act(() => app.cad.set({ batch: sent }));
  await button("In Onshape").click();
  await expect.element(page.getByText("Updating the panel")).toBeVisible();
  await shot("details");
  check();
  await act(() => app.cad.set({ batch: { ...sent, finishing: "restoring" } }));
  await expect.element(page.getByText("Loading the newest model")).toBeVisible();
  check();
});

it("keeps the part still during model switches without reloading the toolbar", async () => {
  const { Model } = cadPanelSlots;
  using _slot = { [Symbol.dispose]: () => void Object.assign(cadPanelSlots, { Model }) };
  const live = Promise.withResolvers<CadViewer>();
  Object.assign(cadPanelSlots, {
    Model: (props: CadModelSlotProps) => (
      <Model {...props}>
        {(...args) => {
          if (args[1]) live.resolve(args[1]);
          return props.children(...args);
        }}
      </Model>
    ),
  });
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(3)) }, { width: 380 });
  await expect.poll(app.model, SLOW).toBe("local");
  await button("5 features").click();
  const card = page.getByRole("region", { name: "Features and variables" });
  const measure = button("Measure");
  await measure.click();
  const viewer = await live.promise;
  const beforeZoom = viewer.camera();
  const settled = Promise.withResolvers<void>();
  using _listen = { [Symbol.dispose]: viewer.onCameraSettled(settled.resolve) };
  const box = viewer.canvas.getBoundingClientRect();
  viewer.canvas.dispatchEvent(
    new WheelEvent("wheel", {
      deltaY: 100,
      clientX: box.x + box.width / 2,
      clientY: box.y + box.height / 2,
      cancelable: true,
    }),
  );
  await settled.promise;
  const view = viewer.camera()!;
  // Zooming also retargets to the face under the cursor, changing the distance it starts from.
  expect(view).not.toEqual(beforeZoom);
  expect(app.model()).toBe("local");
  const destination = row.getByRole("group", { name: "Onshape" });
  const nodes = () => [
    app.panel.element().querySelector("canvas:not([aria-hidden])")!,
    card.element(),
    measure.element(),
    main.element(),
    now.element(),
    destination.element(),
    page.getByTestId("composer-editor").element(),
  ];
  await document.fonts.ready;
  const original = nodes();
  const rects = () => nodes().map((node) => node.getBoundingClientRect().toJSON());
  const before = rects();
  const check = () => {
    expect(viewer.camera()).toEqual(view);
    nodes().forEach((node, i) => expect(node).toBe(original[i]));
    expect(rects()).toEqual(before);
    expect(measure.element()).toHaveAttribute("aria-pressed", "true");
  };
  // Check every frame, since a blank picture or a toolbar remount can last just one.
  const frames = new Set<ReturnType<typeof app.model>>();
  const loading = app.panel.getByText("Loading the model", { exact: true });
  let sawLoading = false;
  let unmounted = false;
  let moved = false;
  let frame = 0;
  const observe = () => {
    frames.add(app.model());
    unmounted ||= original.some((node) => !node.isConnected);
    moved ||= original.some((node, i) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      const old = before[i]!;
      return x !== old.x || y !== old.y || width !== old.width || height !== old.height;
    });
    sawLoading ||= loading.query() !== null;
    // oxlint-disable-next-line t3code/no-frame-waits-in-browser-tests -- inspect the canvas at every paint while changing versions
    frame = requestAnimationFrame(observe);
  };
  observe();
  using _stop = { [Symbol.dispose]: () => cancelAnimationFrame(frame) };
  const answer = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => answer.resolve() };
  app.waiting.for = answer.promise;
  await main.click();
  await expect.poll(() => app.asked.at(-1)?._tag).toBe("synced");
  expect(app.model()).toBe("local");
  check();
  await expect.element(loading).toBeVisible();
  answer.resolve();
  await expect.poll(app.model, SLOW).toBe("synced");
  check();
  await expect.element(loading).not.toBeInTheDocument();
  sawLoading = false;
  const count = app.asked.length;
  for (const [control, color] of [
    [now, "local"],
    [main, "synced"],
    [now, "local"],
  ] as const) {
    await control.click();
    await expect.poll(app.model, SLOW).toBe(color);
    check();
  }
  expect(app.asked).toHaveLength(count);
  expect(sawLoading).toBe(false);
  expect(unmounted).toBe(false);
  expect(moved).toBe(false);
  expect([...frames]).toEqual(["local", "synced"]);
  await expect.element(destination).toHaveTextContent("Not sent");
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/steady-switch-now.png" });
  // An update to the draft must still go through the server.
  await measure.click();
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4), ...rebuilt(rebuiltHere(4)) }));
  await expect
    .poll(() => app.asked.at(-1), SLOW)
    .toMatchObject({ _tag: "local", draftRevision: 4 });
});

it("returns to exact Now during a pending Main read and after a completed switch", async () => {
  const preview = {
    _tag: "ready",
    draftRevision: 3,
    batchId: ready.batchId,
    modelId: "checked",
    featureIds: {},
  } as const;
  await using app = await openPanel({
    draft,
    rebuild: { rebuilding: 3, result: null, preview },
  });
  const exact = row.getByRole("button", { name: "Now, from Onshape" });
  await expect.poll(app.model, SLOW).toBe("batch");
  const measure = button("Measure");
  await measure.click();
  await app.clickModel();
  const reading = page.getByRole("status").filter({ hasText: /^(Area|Length)/ });
  await expect.element(reading, SLOW).toBeVisible();
  const answer = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => answer.resolve() };
  app.waiting.for = answer.promise;
  await main.click();
  await expect.poll(() => app.asked.at(-1)?._tag).toBe("synced");
  const reads = app.asked.length;
  await exact.click();
  await expect.element(measure, SLOW).toBeEnabled();
  expect(app.asked).toHaveLength(reads);
  await expect.element(reading).not.toBeInTheDocument();
  answer.resolve();
  await main.click();
  await expect.poll(app.model, SLOW).toBe("synced");
  const before = app.asked.length;
  const messages: string[] = [];
  const observer = new MutationObserver(() => messages.push(app.panel.element().textContent));
  observer.observe(app.panel.element(), { childList: true, subtree: true });
  using _observe = { [Symbol.dispose]: () => observer.disconnect() };
  await exact.click();
  await expect.poll(app.model, SLOW).toBe("batch");
  expect(app.asked).toHaveLength(before);
  expect(messages.join(" ")).not.toMatch(/Loading the model|Exact shape is coming/);
});
