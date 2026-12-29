import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CAD_WS_METHODS,
  type CadModelFile,
  type CadReadModelInput,
  CadRequestError,
  OnshapeElementId,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Its first transform is slow; importing it here keeps that out of the tests' timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { setAppearanceMode } from "~/hooks/useTheme";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  batchOf,
  CHANGES,
  draftOf,
  installFakeCad,
  MOVED,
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
import { type CadModelPhase, type CadModelSlotProps, cadPanelSlots } from "../panel/slots";
import { CadModelView } from "./CadModelView";
import { createCadStills } from "./cadStills";
import blockUrl from "./fixtures/block.cadm?url";

// Failures these guard against: the panel is told a model is live while another is on screen, so it
// labels and measures the wrong one; a thread's text appears without its model's picture, or with
// another thread's; the view stands out from the panel, in the theme it was opened in or another.

type Color = "red" | "green" | "blue";
const PAINT = { red: [230, 20, 20, 255], green: [20, 200, 20, 255], blue: [20, 40, 230, 255] };

/** A block in one color, as the server would store it. */
async function modelFile(color: Color) {
  const file = await (await fetch(blockUrl)).arrayBuffer();
  const length = new DataView(file).getUint32(4, true);
  const header = new TextDecoder().decode(file.slice(8, 8 + length));
  const painted = JSON.stringify({
    ...JSON.parse(header),
    parts: JSON.parse(header).parts.map((part: object) => ({ ...part, color: PAINT[color] })),
  });
  const json = new TextEncoder().encode(painted.padEnd(Math.ceil(painted.length / 4) * 4));
  const head = new Uint8Array(8);
  head.set(new TextEncoder().encode("CADM"));
  new DataView(head.buffer).setUint32(4, json.length, true);
  return new Blob([head, json, file.slice(8 + length)]);
}

/** The color of the block a person sees in the CAD panel now: that of its last visible canvas. */
function seen(): Color | null {
  const top = [...document.querySelectorAll<HTMLCanvasElement>(`section[aria-label^="CAD"] canvas`)]
    .filter((canvas) => getComputedStyle(canvas).visibility !== "hidden")
    .at(-1);
  if (!top) return null;
  const pixel = new OffscreenCanvas(1, 1).getContext("2d")!;
  pixel.drawImage(top, top.width / 2, top.height / 2, 1, 1, 0, 0, 1, 1);
  const [red, green, blue] = pixel.getImageData(0, 0, 1, 1).data;
  const strongest = Math.max(red!, green!, blue!);
  if (strongest < 60) return null;
  return strongest === red ? "red" : strongest === green ? "green" : "blue";
}

/** The thread whose text is on screen, and the color of its model. */
function onScreen() {
  const thread = /Answer 0 for (cad-\w+)\./.exec(document.body.textContent ?? "")?.[1];
  return `${thread ?? "no text"}, ${seen() ?? "no picture"}`;
}

/** How many stills the browser has saved. Opening a database that is not there yet would create it. */
const savedStills = async () => {
  const databases = await indexedDB.databases();
  if (!databases.some(({ name }) => name === "cadsense-weaver:cad-stills")) return 0;
  return new Promise<number>((resolve, reject) => {
    const opening = indexedDB.open("cadsense-weaver:cad-stills");
    opening.addEventListener("error", () => reject(opening.error));
    opening.addEventListener("success", () => {
      const database = opening.result;
      const counting = database.transaction("stills").objectStore("stills").count();
      counting.addEventListener("success", () => {
        database.close();
        resolve(counting.result);
      });
    });
  });
};

// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- CI draws the real viewer in software, where one test took over 15 s, all of it drawing and not a hidden wait.
vi.setConfig({ testTimeout: 60_000 });

/** The viewer draws in software here, which can take seconds. */
const SLOW = { timeout: 20_000 };

const socket = installFakeSocket();
// One world for the whole file: the app keeps its connection and caches between tests.
const THREADS = ["cad-live", "cad-first", "cad-second", "cad-again", "cad-themes"].map((name) =>
  threadWithHistory(name, 1),
);

async function openApp(first: string) {
  const stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment(THREADS));
  const cad = stack.use(installFakeCad({ draft: draftOf([], 1) }));
  const files = new Map<Color, { readonly url: string; readonly byteLength: number }>();
  for (const color of ["red", "green", "blue"] as const) {
    const blob = await modelFile(color);
    files.set(color, { url: URL.createObjectURL(blob), byteLength: blob.size });
  }
  const models = new Map<string, Color>();
  const asked: Array<ThreadId> = [];
  stack.use(
    answerRpc(CAD_WS_METHODS.readModel, ({ threadId, source }: CadReadModelInput) => {
      asked.push(threadId);
      const modelId = models.get(threadId);
      if (!modelId || source._tag === "local" || source._tag === "milestone")
        return Effect.fail(new CadRequestError({ reason: "no-model" }));
      return Effect.succeed({
        modelId,
        source,
        microversionId: SYNCED,
        relativeUrl: files.get(modelId)!.url,
        byteLength: files.get(modelId)!.byteLength,
      } satisfies CadModelFile);
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1500, 700);
  for (const { id } of THREADS) {
    useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, id), "cad");
  }
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first}`] }),
  );
  await router.load();
  return {
    cad,
    models,
    asked,
    show: async () => {
      stack.use(await render(<AppRoot router={router} />, { router: false }));
    },
    row: (name: string) => {
      const key = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(name)));
      return page.elementLocator(document.querySelector(`[data-thread-item="${key}"]`)!);
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

/** Reports every phase the panel is told, in the render that tells it. */
function listen(onPhase: (props: CadModelSlotProps, phase: CadModelPhase) => void): Disposable {
  const shipped = cadPanelSlots.Model;
  Object.assign(cadPanelSlots, {
    Model: (props: CadModelSlotProps) => (
      <CadModelView {...props}>
        {(phase, viewer, onScreen, failure) => {
          onPhase(props, phase);
          expect(viewer !== null).toBe(phase === "live");
          return props.children(phase, viewer, onScreen, failure);
        }}
      </CadModelView>
    ),
  });
  return { [Symbol.dispose]: () => void Object.assign(cadPanelSlots, { Model: shipped }) };
}

it("says a model is live only while that model is on screen", async () => {
  await using app = await openApp("cad-live");
  const told: Array<string> = [];
  using _slot = listen(({ revision }, phase) => {
    const what = `${revision.includes(SYNCED) ? "old" : "new"} revision: ${phase}`;
    told.push(phase === "live" ? `${what} ${seen()}` : what);
  });
  app.models.set("cad-live", "red");
  await app.show();
  await vi.waitFor(() => expect(told.at(-1)).toBe("old revision: live red"), SLOW);
  app.models.set("cad-live", "green");
  await act(() => app.cad.set({ draft: draftOf([], 2, MOVED) }));
  await vi.waitFor(() => expect(told.at(-1)).toBe("new revision: live green"), SLOW);
  expect(new Set(told.filter((line) => line.includes("live")))).toEqual(
    new Set(["old revision: live red", "new revision: live green"]),
  );
});

it("shows the model of another part studio in the same document", async () => {
  await using app = await openApp("cad-live");
  app.models.set("cad-live", "red");
  await app.show();
  await vi.waitFor(() => expect(onScreen()).toBe("cad-live, red"), SLOW);
  app.models.set("cad-live", "green");
  // All part studios of a document share its microversion.
  const draft = draftOf([], 2);
  const manifest = draft.manifest!;
  const source = { ...manifest.source, elementId: OnshapeElementId.make("9".repeat(24)) };
  await act(() => app.cad.set({ draft: { ...draft, manifest: { ...manifest, source } } }));
  await vi.waitFor(() => expect(onScreen()).toBe("cad-live, green"), SLOW);
});

it("shows a thread's text and its model's picture in the same frame", async () => {
  await using app = await openApp("cad-first");
  const before = await savedStills();
  app.models.set("cad-first", "red").set("cad-second", "blue");
  await app.show();
  await vi.waitFor(() => expect(onScreen()).toBe("cad-first, red"), SLOW);
  await vi.waitFor(async () => expect(await savedStills()).toBe(before + 1), SLOW);
  await app.row("cad-second").click();
  await vi.waitFor(() => expect(onScreen()).toBe("cad-second, blue"), SLOW);
  const asked = app.asked.length;
  await app.row("cad-first").hover();
  await vi.waitFor(() => expect(app.asked.length).toBeGreaterThan(asked), SLOW);

  // Every frame is looked at, because one frame with the wrong picture is the failure.
  // oxlint-disable-next-line t3code/no-frame-waits-in-browser-tests
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const frames: Array<string> = [];
  let clickedAt = Infinity;
  const clicked = app.row("cad-first").click();
  const mark = () => (clickedAt = frames.length);
  void clicked.then(mark, mark);
  // By frames and not by time, because a slow machine draws only a few a second.
  while (frames.at(-1) !== "cad-first, red") {
    if (frames.length - clickedAt > 300)
      throw new Error(`Saw only ${[...new Set(frames)].join(" and ")}.`);
    frames.push(onScreen());
    await frame();
  }
  await clicked;
  expect([...new Set(frames)]).toEqual(["cad-second, blue", "cad-first, red"]);
});

it("shows the model once the server is back when the panel opened without it", async () => {
  await using app = await openApp("cad-again");
  const phases: Array<CadModelPhase> = [];
  using _slot = listen((_props, phase) => phases.push(phase));
  app.models.set("cad-again", "green");
  await app.show();
  await vi.waitFor(() => expect(phases.at(-1)).toBe("live"), SLOW);
  const ref = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("cad-again"));
  await act(() => useRightPanelStore.getState().close(ref));
  phases.length = 0;
  socket.drop();
  await act(() => useRightPanelStore.getState().open(ref, "cad"));
  await vi.waitFor(() => expect(phases.at(-1)).toBe("live"), SLOW);
  expect(phases).not.toContain("failed");
  expect(seen()).toBe("green");
});

/** The colors a person sees across the CAD panel, above the model's shadow, and its own background. */
async function acrossPanel() {
  const panel = document.querySelector<HTMLElement>(`section[aria-label^="CAD"]`)!;
  const { base64 } = await page.screenshot({
    element: panel,
    base64: true,
    // The rail and its shadow disappear when the viewer yields to a still. Compare the model
    // and its background across the full width underneath the tools.
    style: 'section[aria-label^="CAD"] [role="toolbar"] { visibility: hidden; }',
  });
  const picture = await createImageBitmap(
    await (await fetch(`data:image/png;base64,${base64}`)).blob(),
  );
  const context = new OffscreenCanvas(picture.width, picture.height).getContext("2d")!;
  context.fillStyle = getComputedStyle(panel).backgroundColor;
  context.fillRect(0, 0, 1, 1);
  const background = context.getImageData(0, 0, 1, 1).data.join();
  context.drawImage(picture, 0, 0);
  const { data } = context.getImageData(0, Math.round(picture.height * 0.35), picture.width, 1);
  const row = Array.from({ length: picture.width }, (_, x) => data.slice(x * 4, x * 4 + 4));
  return { background, row };
}

/** Everything left of the model must be the panel's own color, up to the model's edge. */
async function expectBlended() {
  const { background, row } = await acrossPanel();
  const edge = row.findIndex((color) => color.join() !== background);
  const [red, green] = row[Math.round(row.length / 2)]!;
  expect(red! - green!).toBeGreaterThan(60);
  expect(edge).toBeGreaterThan(10);
  // Where the panel's color ends, the red block starts, with nothing in between.
  const [firstRed, firstGreen] = row[edge + 4]!;
  expect(firstRed! - firstGreen!).toBeGreaterThan(60);
  return background;
}

it("shows the panel itself around the model, live or still, also after the theme changes", async () => {
  await using app = await openApp("cad-themes");
  await using stack = new AsyncDisposableStack();
  stack.defer(() => void setAppearanceMode("dark"));
  const phases: Array<CadModelPhase> = [];
  using _slot = listen(({ threadRef }, phase) => {
    if (threadRef.threadId === "cad-themes") phases.push(phase);
  });
  const thread = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("cad-themes"));
  // With its border, an even width inside. The still is centered, so an odd one puts it half a pixel off.
  localStorage.setItem(`t3code:preview-panel-width:${scopedThreadKey(thread)}`, "541");
  const before = await savedStills();
  app.models.set("cad-themes", "red").set("cad-second", "blue");
  await act(() => void setAppearanceMode("dark"));
  await app.show();
  await vi.waitFor(() => expect(phases.at(-1)).toBe("live"), SLOW);
  await vi.waitFor(async () => expect(await savedStills()).toBeGreaterThan(before), SLOW);
  // Read back from the disk, as after a restart: clear, with a shadow, around a solid model.
  const saved = (await createCadStills().get(`${scopedThreadKey(thread)}:synced`))!.picture;
  const copy = new OffscreenCanvas(saved.width, saved.height).getContext("2d")!;
  copy.drawImage(saved, 0, 0);
  const { data } = copy.getImageData(0, 0, saved.width, saved.height);
  const alphas = new Set(data.filter((_, i) => i % 4 === 3));
  expect(data[3]).toBe(0);
  expect(alphas).toContain(255);
  expect([...alphas].filter((alpha) => alpha > 5 && alpha < 50).length).toBeGreaterThan(20);

  // The model is new on screen, so it fades in, and is pale until then. Nothing after this may fade.
  const canvases = [...document.querySelectorAll('section[aria-label^="CAD"] canvas')];
  const fades = () => canvases.flatMap((canvas) => canvas.getAnimations());
  await vi.waitFor(() => expect(fades()).toEqual([]), SLOW);
  const dark = await expectBlended();
  await act(() => void setAppearanceMode("light"));
  const light = await expectBlended();
  expect(light).not.toBe(dark);

  // Another panel takes the only viewer, as a popped-out thread does, and leaves this one its still.
  const live = await acrossPanel();
  const container = document.createElement("div");
  container.style.cssText = "position:fixed;left:0;bottom:0;width:120px;height:120px";
  document.body.append(container);
  const other = (
    <CadModelView
      threadRef={scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("cad-second"))}
      visible
      source={{ _tag: "synced", base: null }}
      revision={SYNCED}
      facts={{ source: { _tag: "synced", base: null }, localResult: null, milestone: null }}
    >
      {() => null}
    </CadModelView>
  );
  stack.use(await render(other, { container, router: false }));
  await vi.waitFor(() => expect(phases.at(-1)).toBe("still"), SLOW);
  const still = await acrossPanel();
  // One picture takes the place of the other without a visible change.
  const difference = still.row.map((color, x) =>
    Math.max(...color.map((channel, i) => Math.abs(channel - live.row[x]![i]!))),
  );
  expect(Math.max(...difference)).toBeLessThanOrEqual(2);
  expect(await expectBlended()).toBe(light);
  await act(() => void setAppearanceMode("dark"));
  expect(await expectBlended()).toBe(dark);
  expect(phases.at(-1)).toBe("still");
});

it("keeps the exact part live as its preview becomes the branch and then Main", async () => {
  await using app = await openApp("cad-live");
  const phases: string[] = [];
  using _slot = listen(({ source }, phase) => phases.push(source._tag + " " + phase));
  const batch = {
    ...batchOf(
      { _tag: "merged", mergedInto: SYNCED, microversionId: MOVED, unchecked: false },
      {
        agreed: {},
        finishing: "updating",
        hasBranchShape: true,
      },
    ),
    checkedModelId: "red",
  };
  const preview = {
    _tag: "ready",
    batchId: batch.batchId,
    featureIds: {},
    draftRevision: 3,
    modelId: "red",
  } as const;
  const result = rebuiltHere(3);
  app.models.set("cad-live", "red");
  const verdict = {
    _tag: "agrees",
    draftRevision: 3,
    models: { localModelId: result.modelId!, onshapeModelId: preview.modelId },
  } as const;
  app.cad.set({
    draft: draftOf(CHANGES, 3),
    rebuild: { result, rebuilding: null, preview, verdict },
  });
  await app.show();
  await vi.waitFor(() => expect(phases.at(-1)).toBe("local live"), SLOW);
  expect(seen()).toBe("red");
  phases.length = 0;
  const { checkedModelId: _file, finishing: _step, hasBranchShape: _shape, ...sent } = batch;
  await act(() =>
    app.cad.set({
      batch: { ...sent, checkedBranch: null, state: { _tag: "checking" } },
      rebuild: { result: null, rebuilding: null },
    }),
  );
  expect(phases.at(-1)).toBe("local live");
  await act(() => app.cad.set({ batch: { ...batch, state: { _tag: "merging" } } }));
  await act(() => app.cad.set({ batch, syncing: true }));
  await act(() => app.cad.set({ rebuild: { result: null, rebuilding: null } }));
  await vi.waitFor(() => expect(phases.at(-1)).toBe("batch live"), SLOW);
  await act(() => app.cad.set({ draft: draftOf([...CHANGES, CHANGES[0]!], 4) }));
  await expect.element(page.getByText("Without your latest changes")).toBeVisible();
  expect(phases.at(-1)).toBe("batch live");
  // Cleanup can arrive before the debounced copy status.
  const { finishing: _, hasBranchShape: _has, checkedModelId: _id, ...done } = batch;
  await act(() => app.cad.set({ batch: { ...done, branchWorkspaceId: null } }));
  expect(phases.at(-1)).toBe("batch live");
  await act(() =>
    app.cad.set({ draft: draftOf(CHANGES, 5, MOVED), syncing: false, shapeModelId: "red" }),
  );
  await vi.waitFor(() => expect(phases.at(-1)).toBe("synced live"), SLOW);
  await expect.element(page.getByText("Without your latest changes")).toBeVisible();
  await act(() => app.cad.set({ draft: draftOf([], 6, MOVED) }));
  await expect.element(page.getByText("Without your latest changes")).not.toBeInTheDocument();
  expect(phases.filter((step) => !step.endsWith(" live"))).toEqual([]);
  expect(seen()).toBe("red");
  app.models.set("cad-live", "green");
  await act(() =>
    app.cad.set({ shapeStoredAt: "2026-03-17T19:12:32.000Z", shapeModelId: "green" }),
  );
  await vi.waitFor(() => expect(seen()).toBe("green"), SLOW);
});
