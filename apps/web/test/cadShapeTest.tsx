import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CAD_WS_METHODS,
  type CadLocalResult,
  type CadModelSource,
  type CadReadModelInput,
  CadRequestError,
  OnshapeElementId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { expect, vi } from "vite-plus/test";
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
  rebuiltHere,
  SYNCED,
} from "./fakeCad";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "./fakeEnvironment";
import { installFakeSocket } from "./fakeSocket";
import { act, render } from "./render";
import { createCadStills } from "../src/cad/store/cadStills";
import blockUrl from "../src/cad/store/fixtures/block.cadm?url";

// Drawing the viewer in software on CI can take longer than the default 15 seconds.
vi.setConfig({ testTimeout: 60_000 });

/** The viewer draws in software here, which can take seconds. */
export const SLOW = { timeout: 20_000 };

const COLORS = {
  synced: [230, 20, 20, 255],
  local: [20, 200, 20, 255],
  batch: [20, 40, 230, 255],
  milestone: [200, 200, 20, 255],
} satisfies Record<CadModelSource["_tag"], ReadonlyArray<number>>;

export const thread = threadWithHistory("thread-shapes", 1);
export const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
/** The app keeps what a server once said about a thread, so this one is only for a server without the row. */
export const plainThread = threadWithHistory("thread-without-shapes", 1);
/** Its model never arrives. */
export const stuckThread = threadWithHistory("thread-stuck", 1);
export const socket = installFakeSocket();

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
  readonly localColor: readonly [number, number, number, number];
  readonly on: typeof thread;
  /** To leave for and come back from. */
  readonly others: ReadonlyArray<typeof thread>;
  readonly keybindings?: ResolvedKeybindingsConfig;
}

export async function openPanel(
  world: Partial<CadWorld>,
  {
    width = 760,
    theme = "dark",
    on = thread,
    others = [],
    keybindings,
    localColor,
  }: Partial<Opening> = {},
) {
  const ref = scopeThreadRef(ENVIRONMENT_ID, on.id);
  const stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment(
      on === thread ? [thread, stuckThread] : [on, ...others],
      keybindings && { keybindings },
    ),
  );
  const cad = stack.use(installFakeCad(world));
  const files = new Map<string, { readonly relativeUrl: string; readonly byteLength: number }>();
  for (const [name, color] of Object.entries(COLORS)) {
    const block = await blockIn(name === "local" && localColor ? localColor : color);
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
    /** A different color for a temporary file delivered outside readModel. */
    temporaryFile: files.get("batch")!,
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
    // Measure can be enabled before capture finishes. Check the opening
    // thread's saved picture as a new window would, before navigating away.
    waitForSavedView: async (view: number | "synced" | "batch") => {
      // An Onshape preview uses the batch file in the draft's local slot.
      const key = scopedThreadKey(ref) + (view === "synced" ? ":synced" : ":local");
      const stills = createCadStills();
      if (typeof view === "number") {
        await expect.poll(async () => (await stills.get(key))?.draft?.revision, SLOW).toBe(view);
      } else {
        await expect.poll(async () => (await stills.get(key))?.modelId, SLOW).toBe(view);
      }
    },
    goTo: (next: typeof thread) => {
      useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, next.id), "cad");
      return act(() => router.navigate({ href: `/${ENVIRONMENT_ID}/${next.id}` }));
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

export const button = (name: string | RegExp) => page.getByRole("button", { name });
export const row = page.getByRole("group", { name: "Shapes" });
export const main = row.getByRole("button", { name: "Main, from Onshape" });
export const now = row.getByRole("button", { name: /^Now, from this computer/ });
export const branch = row.getByRole("button", { name: "Branch, from Onshape" });
export const label = page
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
export const expectPicture = async (version: typeof main, color: keyof typeof COLORS) => {
  const canvas = await previewOf(version);
  await expect.poll(() => colorIn(canvas), SLOW).toBe(color);
  await expect.element(canvas).toBeVisible();
  return canvas;
};

export const expectNoPicture = async (version: typeof main) => {
  const canvas = await previewOf(version);
  await expect.element(canvas).toHaveAttribute("data-preview", "empty");
  expect(canvas.hidden).toBe(true);
  expect(colorIn(canvas)).toBeNull();
};
export const closePreview = async (version: typeof main) => {
  await userEvent.unhover(version);
  // A closing tooltip loses its role while its picture is still fading out.
  await expect.poll(() => document.querySelector('[data-slot="tooltip-popup"]'), SLOW).toBeNull();
};

export const draft = draftOf(CHANGES, 3);
export const rebuilt = (result: CadLocalResult | null, rebuilding: number | null = null) => ({
  rebuild: { rebuilding, result },
});
export const ready = batchOf({ _tag: "ready-to-merge", problems: [] });

/** A rebuild whose shape cannot be shown, because the part itself comes out differently here. */
export const untrusted = (revision: number) =>
  rebuiltHere(revision, "outline", {
    modelId: null,
    stop: {
      featureId: null,
      reason: "differs-from-onshape",
      message: "This part does not come out here as Onshape has it.",
    },
  });

export const merge = { mergedInto: SYNCED, microversionId: MOVED, unchecked: false };

/** Of a part that this computer cannot rebuild, whatever is changed. The draft stops there as well. */
export const withoutPreview = (revision: number, fields: Partial<CadLocalResult> = {}) => {
  const stop = {
    ...rebuiltHere(revision, "outline").stop!,
    unbuildable: "Timing belt",
    noShapeWhy: "This computer could not rebuild the original part completely.",
  };
  return rebuiltHere(revision, "outline", { modelId: null, stop, originalStop: stop, ...fields });
};

// Whether anybody sees it. For a screen reader it is there in any case.
export const isSeen = (locator: typeof label) => {
  const { x, y, width, height } = locator.element().getBoundingClientRect();
  return locator.element().contains(document.elementFromPoint(x + width / 2, y + height / 2));
};

export const sizeDraft = (revision: number, expression: string, version = SYNCED) => ({
  ...draftOf([], revision, version),
  variableChanges: [
    { elementId: OnshapeElementId.make("8".repeat(24)), name: "width", expression },
  ],
});
