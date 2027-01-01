import { OnshapeElementId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { milestoneOf, MOVED, rebuiltHere } from "../../../test/fakeCad";
import type { DownloadReply, DownloadRequest } from "../store/downloadModel";
import { act, fakeTimers } from "../../../test/render";
import { threadWithHistory } from "../../../test/fakeEnvironment";
import { cadPanelSlots, type CadModelSlotProps } from "./slots";
import {
  button,
  label,
  main,
  now,
  openPanel,
  rebuilt,
  sizeDraft,
  SLOW,
  withoutPreview,
} from "../../../test/cadShapeTest";

// The estimate must never become a saved model, an input to a tool, or a substitute for a refused
// drawing. Hold the real file back to separate publication from its first frame.
const change = sizeDraft(3, "60 mm");
const sizes = {
  elementId: change.variableChanges[0]!.elementId,
  name: "Sizes",
  variables: [{ name: "width", type: "LENGTH", expression: "36 mm", value: "0.036 meter" }],
};
const draft = {
  ...change,
  variableStudios: [sizes],
  variableTables: [{ variableStudioReference: { referenceElementId: sizes.elementId }, ...sizes }],
};
const world = { draft, shapeModelId: "synced", ...rebuilt(null, 3) };
const withEstimate = (app: Awaited<ReturnType<typeof openPanel>>, revision = 3) => ({
  rebuilding: revision,
  result: null,
  estimate: {
    source: draft.manifest!.source,
    draftRevision: revision,
    baseModelId: world.shapeModelId,
    modelId: "ephemeral-" + revision,
    ...app.temporaryFile,
  },
});

const measure = button("Measure");
const section = button("Section");
const send = button(/^Send to Onshape/);
const notice = page.getByText(
  /Without your latest changes|No preview of changes|Loading the model|Some changes may not be visible|Exact shape is coming/,
);

it("keeps Now and Send steady and picking off until the replacement frame", async () => {
  await using app = await openPanel(world);
  await expect.element(measure, SLOW).toBeEnabled();
  const building = withEstimate(app);
  await act(() => app.cad.set({ rebuild: building }));
  await expect.poll(app.model, SLOW).toBe("batch");
  expect(app.model()).toBe("batch");
  await expect.element(now, SLOW).toHaveAttribute("aria-pressed", "true");
  await button(/^\d+ features$/).click();
  await button("Variables").click();
  const field = page.getByLabelText("#width Value");
  await expect.element(field).toHaveValue("60 mm");
  await document.fonts.ready;
  const positions = () =>
    [now, send, measure].map((control) => {
      const { x, y } = control.element().getBoundingClientRect();
      return [x, y];
    });
  const initial = positions();
  const quiet = () => {
    expect(now.element()).toHaveAttribute("aria-pressed", "true");
    expect(main.element()).toHaveAttribute("aria-pressed", "false");
    expect(send.element()).toBeEnabled();
    expect(field.element()).toHaveValue("60 mm");
    expect(notice.elements()).toHaveLength(0);
    expect(page.getByRole("img", { name: /^Onshape Main/ }).elements()).toHaveLength(0);
    expect(positions()).toEqual(initial);
  };
  const locked = () => {
    expect(measure.element()).toBeDisabled();
    expect(section.element()).toBeDisabled();
    expect(button("Add fillet").element()).toHaveAttribute("aria-disabled", "true");
  };
  quiet();
  locked();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/size-estimate.png" });
  const read = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => read.resolve() };
  app.waiting.of = ["local"];
  app.waiting.for = read.promise;
  await act(() => app.cad.set(rebuilt(rebuiltHere(3))));
  await expect.poll(() => app.asked.at(-1)?._tag).toBe("local");
  expect(app.model()).toBe("batch");
  quiet();
  locked();
  read.resolve();
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(measure).toBeEnabled();
  await expect.element(section).toBeEnabled();
  quiet();
});

it("respects Main, resumes Now and sends the saved revision during an estimate", async () => {
  await using app = await openPanel(world, { on: threadWithHistory("estimate-main", 1) });
  await expect.element(measure, SLOW).toBeEnabled();
  const building = withEstimate(app);
  await act(() => app.cad.set({ rebuild: building }));
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect.element(now, SLOW).toBeEnabled();
  await main.click();
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(measure).toBeEnabled();
  await expect.element(now).toBeEnabled();
  await now.click();
  await expect.poll(app.model, SLOW).toBe("batch");
  await send.click();
  await expect
    .poll(() => app.cad.calls.filter((call) => call.method === "apply"))
    .toMatchObject([{ input: { revision: 3 } }]);
});

it("rejects mismatched estimates and restores the normal notice when the build is withheld", async () => {
  await using app = await openPanel(world, { on: threadWithHistory("estimate-mismatched", 1) });
  await expect.element(measure, SLOW).toBeEnabled();
  const building = withEstimate(app);
  await act(() => app.cad.set({ rebuild: building }));
  await expect.poll(app.model, SLOW).toBe("batch");
  const { estimate } = building;
  for (const different of [
    { draftRevision: 2 },
    { source: { ...estimate.source, microversionId: MOVED } },
    { baseModelId: "previous" },
    { source: { ...estimate.source, elementId: OnshapeElementId.make("7".repeat(24)) } },
  ]) {
    await act(() =>
      app.cad.set({ rebuild: { ...building, estimate: { ...estimate, ...different } } }),
    );
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(measure).toBeEnabled();
  }
  await act(() => app.cad.set({ rebuild: building }));
  await expect.poll(app.model, SLOW).toBe("batch");
  await act(() =>
    app.cad.set({ rebuild: { ...building, rebuilding: null, result: withoutPreview(3) } }),
  );
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(main).toHaveAttribute("aria-pressed", "true");
  await expect.element(measure).toBeEnabled();
  await expect.element(page.getByText("No preview of changes for this part")).toBeVisible();
});

// Consecutive changes still refer to the synced base. Neither a real file arriving
// before the rows nor a superseded estimate can unlock the tools.
it("follows Enter from 60 to 48 and back to 60 with the rows held", async () => {
  await using app = await openPanel({ ...world, ...rebuilt(rebuiltHere(3)) });
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(measure, SLOW).toBeEnabled();
  await button(/^\d+ features$/).click();
  await button("Variables").click();
  const field = page.getByLabelText("#width Value");
  await expect.element(field).toHaveValue("60 mm");
  const quiet = (value: string) => {
    expect(field.element()).toHaveValue(value);
    expect(now.element()).toHaveAttribute("aria-pressed", "true");
    expect(measure.element()).toBeDisabled();
    expect(section.element()).toBeDisabled();
    expect(notice.elements()).toHaveLength(0);
  };
  for (const [revision, value] of [
    [4, "48 mm"],
    [5, "60 mm"],
  ] as const) {
    const rows = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => rows.resolve() };
    app.cad.holdDrafts(rows.promise);
    await userEvent.fill(field, value);
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => app.cad.draft()?.revision).toBe(revision);
    const building = withEstimate(app, revision);
    await act(() => app.cad.set({ rebuild: { ...building, result: rebuiltHere(revision - 1) } }));
    await expect.poll(app.model, SLOW).toBe("batch");
    quiet(value);
    await act(() => app.cad.set(rebuilt(rebuiltHere(revision))));
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(button("Clay view"), SLOW).toBeEnabled();
    quiet(value);
    rows.resolve();
    await expect.element(field).toHaveAttribute("data-saved");
    await expect.element(measure).toBeEnabled();
  }
  expect(app.asked.every((source) => source._tag === "local")).toBe(true);
});

// A new keystroke holds the visible picture. It must not request Main behind the editor.
it.each([
  "real",
  "second Enter",
  "local",
  "local before copy",
  "local with copy",
  "idle",
  "typing again",
  "before copy",
  "rows first",
  "during download",
  "withdrawn",
  "section",
])("keeps the visible estimate while typing the next size (%s)", async (order) => {
  const { Model } = cadPanelSlots;
  using _slot = { [Symbol.dispose]: () => void Object.assign(cadPanelSlots, { Model }) };
  const offered: Array<string | undefined> = [];
  Object.assign(cadPanelSlots, {
    Model: (props: CadModelSlotProps) => {
      offered.push(props.estimate?.modelId);
      return <Model {...props} />;
    },
  });
  const prior = order.startsWith("local") ? rebuiltHere(2) : null;
  await using app = await openPanel(
    { ...world, ...rebuilt(prior, 3) },
    { on: threadWithHistory("estimate-typing-" + order.replaceAll(" ", "-"), 1) },
  );
  await expect.element(measure, SLOW).toBeEnabled();
  await button(/^\d+ features$/).click();
  await button("Variables").click();
  const field = page.getByLabelText("#width Value");
  if (order === "section") {
    await section.click();
    await button("Cut across Y").click();
  }
  const building = { ...withEstimate(app), result: prior };
  await act(() => app.cad.set({ rebuild: building }));
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  offered.length = 0;
  if (order === "section") {
    expect(section.element()).toBeDisabled();
    expect(page.getByRole("group", { name: "Section" }).elements()).toHaveLength(0);
    await act(() => app.cad.set(rebuilt(rebuiltHere(3))));
    await expect.element(section).toBeEnabled();
    await expect.element(button("Cut across Y")).toHaveAttribute("aria-pressed", "true");
    return;
  }
  if (order === "withdrawn") {
    // An explicit withdrawal on the current revision rejects the estimate.
    await act(() =>
      app.cad.set({
        rebuild: {
          rebuilding: 3,
          result: withoutPreview(2),
          preview: { _tag: "building", draftRevision: 3 },
        },
      }),
    );
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(main).toHaveAttribute("aria-pressed", "true");
    await expect.element(measure).toBeEnabled();
    await act(() => app.cad.set(rebuilt(rebuiltHere(3))));
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(measure).toBeEnabled();
    return;
  }
  await userEvent.fill(field, "48 mm");
  await act(() =>
    app.cad.set({
      rebuild: { ...building, preview: { _tag: "building", draftRevision: 3 } },
    }),
  );
  expect(new Set(offered)).toEqual(new Set([building.estimate.modelId]));
  expect(field.element()).toHaveValue("48 mm");
  expect(measure.element()).toBeDisabled();
  if (order === "real") {
    await act(() => app.cad.set(rebuilt(rebuiltHere(3))));
    await expect.poll(app.model, { timeout: 4000 }).toBe("local");
    expect(field.element()).toHaveValue("48 mm");
    expect(now.element()).toHaveAttribute("aria-pressed", "true");
    return;
  }
  const file = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => file.resolve() };
  if (order === "during download") {
    app.waiting.of = ["local"];
    app.waiting.for = file.promise;
    await act(() => app.cad.set(rebuilt(rebuiltHere(3))));
    await expect.poll(() => app.asked.at(-1)?._tag).toBe("local");
    expect(app.model()).toBe("batch");
  }
  if (order === "rows first") {
    // A read started when the table users became known can return the
    // just-saved rows before the next copy status reaches the panel.
    app.cad.holdDrafts(file.promise);
    await act(() =>
      app.cad.set({
        draft: { ...draft, variableStudios: [{ ...sizes, usedBy: ["Cover"] }] },
        rebuild: withEstimate(app, 4),
      }),
    );
    await act(() => app.cad.set({ isSilent: true }));
  }
  if (order === "local before copy") await act(() => app.cad.set(rebuilt(prior, 4)));
  if (order === "local with copy") await act(() => app.cad.set({ isSilent: true }));
  if (order === "before copy") {
    // The rebuild can lead the debounced local copy subscription.
    await act(() => app.cad.set(rebuilt(null, 4)));
    expect(new Set(offered)).toEqual(new Set([building.estimate.modelId]));
    await act(() => app.cad.set({ rebuild: withEstimate(app, 4) }));
    expect(new Set(offered)).toEqual(new Set([building.estimate.modelId]));
  }
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => app.cad.draft()?.revision).toBe(4);
  if (order === "rows first") {
    file.resolve();
    await expect.element(field).toHaveAttribute("data-saved");
    expect(new Set(offered)).toEqual(new Set([building.estimate.modelId]));
    await act(() => app.cad.set({ isSilent: false }));
  }
  if (order === "before copy" || order === "rows first") {
    await expect.poll(() => offered.at(-1)).toBe("ephemeral-4");
    return;
  }
  if (order === "during download") offered.length = 0;
  {
    using _clock = prior ? fakeTimers() : undefined;
    await act(() => app.cad.set({ ...rebuilt(prior, 4), isSilent: false }));
    file.resolve();
    if (prior) {
      // The cached real file can arrive well after the second Enter. Even a
      // superseded request to show the old file can paint it in that interval.
      await act(() => vi.advanceTimersByTime(450));
      expect(app.model()).toBe("batch");
    }
  }
  expect(new Set(offered)).toEqual(new Set([building.estimate.modelId]));
  expect(now.element()).toHaveAttribute("aria-pressed", "true");
  if (order === "idle") {
    await act(() => app.cad.set(rebuilt(null)));
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(measure).toBeEnabled();
    return;
  }
  if (order === "typing again") await userEvent.fill(field, "40 mm");
  if (!prior || order === "local") {
    await act(() => app.cad.set({ rebuild: { ...withEstimate(app, 4), result: prior } }));
    await expect.poll(() => offered.at(-1)).toBe("ephemeral-4");
  }
  await act(() => app.cad.set(rebuilt(rebuiltHere(4))));
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(measure).toBeEnabled();
  expect(field.element()).toHaveValue(order === "typing again" ? "40 mm" : "48 mm");
});

it.each(["automatic", "picked"])(
  "keeps Main available after an estimate download returns 404 (%s)",
  async (mode) => {
    await using app = await openPanel(world, { on: threadWithHistory("estimate-gone-" + mode, 1) });
    await expect.element(measure, SLOW).toBeEnabled();
    const building = withEstimate(app);
    const relativeUrl = building.estimate.relativeUrl;
    const downloading = Promise.withResolvers<() => void>();
    const post = Worker.prototype.postMessage;
    using _observe = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      ...args
    ) {
      const request: DownloadRequest = args[0];
      if (request.type === "download" && request.url === relativeUrl) {
        downloading.resolve(() => {
          const data: DownloadReply = {
            id: request.id,
            error: "The model download failed with 404.",
            lost: false,
          };
          this.dispatchEvent(new MessageEvent("message", { data }));
        });
        return;
      }
      Reflect.apply(post, this, args);
    });
    await act(() =>
      app.cad.set({
        rebuild: { ...building, estimate: { ...building.estimate, relativeUrl } },
      }),
    );
    const revoke = await downloading.promise;
    await act(revoke);
    await expect.element(main).toHaveAttribute("aria-pressed", "true");
    expect(app.model()).toBe("synced");
    expect(measure.element()).toBeEnabled();
    expect(now.element()).toBeDisabled();
    expect(page.getByText(/could not open|download failed/i).elements()).toHaveLength(0);
    if (mode === "picked") {
      await main.click();
      expect(now.element()).toBeDisabled();
      return;
    }
    await act(() => app.cad.set(rebuilt(rebuiltHere(3))));
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(now).toHaveAttribute("aria-pressed", "true");
  },
);

it.each(["first edit", "restore", "restore before save reply"])(
  "keeps the header quiet through Enter and the real frame (%s)",
  async (step) => {
    const restore = step !== "first edit";
    const partial = withoutPreview(3, {
      partly: {
        modelId: "partial-3",
        features: [],
        made: [{ partId: "plate", name: "Plate" }],
        doubtful: [{ partId: "gear", name: "Gear" }],
        leftOut: [],
      },
    });
    await using app = await openPanel(
      {
        ...world,
        // The row already identifies Main before the edit. It disappears on restore.
        milestones: restore ? [] : [milestoneOf("Gears", 2)],
        draft: restore ? draft : { ...draft, variableChanges: [] },
        rebuild: {
          result: restore ? partial : null,
          rebuilding: null,
          preview: { _tag: "building", draftRevision: 3 },
        },
      },
      { on: threadWithHistory("size-header-" + step, 1) },
    );
    await expect.element(measure, SLOW).toBeEnabled();
    await button(/^\d+ features$/).click();
    await button("Variables").click();
    const field = page.getByLabelText("#width Value");
    await expect.element(field).toHaveValue(restore ? "60 mm" : "36 mm");
    await userEvent.fill(field, restore ? "36 mm" : "60 mm");
    const file = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => file.resolve() };
    app.waiting.of = [restore ? "synced" : "local"];
    app.waiting.for = file.promise;
    const messages = new Set<string>();
    const record = () => {
      for (const node of label.elements()) {
        if (!node.hasAttribute("data-silent")) messages.add(node.textContent ?? "");
      }
    };
    const observer = new MutationObserver(record);
    using _observer = { [Symbol.dispose]: () => observer.disconnect() };
    observer.observe(document.body, { childList: true, attributes: true, subtree: true });
    const reply = Promise.withResolvers<void>();
    using _answer = { [Symbol.dispose]: () => reply.resolve() };
    if (step === "restore before save reply") app.cad.answerSaves(reply.promise);
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => app.cad.draft()?.revision).toBe(4);
    if (restore) {
      await act(() =>
        app.cad.set({
          draft: { ...draft, revision: 4, variableChanges: [] },
          ...rebuilt(partial, 4),
        }),
      );
      expect.soft(messages).toEqual(new Set());
      reply.resolve();
      await expect.poll(() => app.asked.at(-1)?._tag).toBe("synced");
      await act(() => app.cad.set(rebuilt(withoutPreview(4))));
    } else {
      await act(() => app.cad.set({ rebuild: withEstimate(app, 4) }));
      await expect.poll(app.model, SLOW).toBe("batch");
      await act(() => app.cad.set(rebuilt(rebuiltHere(4))));
      await expect.poll(() => app.asked.at(-1)?._tag).toBe("local");
    }
    expect(messages).toEqual(new Set());
    file.resolve();
    await expect.poll(app.model, SLOW).toBe(restore ? "synced" : "local");
    await expect.element(measure, SLOW).toBeEnabled();
  },
);

// A different chat can reject the worker file underlying an estimate
// after the next edit has already started and the old lease is gone.
it.each([false, true])(
  "withdraws a derived estimate across saves when its source is rejected (typing %s)",
  async (typing) => {
    const source = withoutPreview(2, {
      partly: {
        modelId: "source",
        features: [],
        made: [],
        doubtful: [],
        leftOut: [],
        bodyPreview: true,
      },
    });
    await using app = await openPanel({ ...world, ...rebuilt(source, 3) });
    await expect.poll(app.model, SLOW).toBe("local");
    // A saved still has the same color. Only a live viewer accepts an estimate.
    await expect.element(button("Clay view"), SLOW).toBeEnabled();
    const building = withEstimate(app);
    const estimate = {
      ...building.estimate,
      sourceDrawing: { draftRevision: 2, modelId: "source" },
    };
    await act(() => app.cad.set({ rebuild: { ...building, result: source, estimate } }));
    await expect.poll(app.model, SLOW).toBe("batch");
    await act(() =>
      app.cad.set({
        draft: {
          ...sizeDraft(4, "48 mm"),
          variableStudios: draft.variableStudios,
          variableTables: draft.variableTables,
        },
        ...rebuilt(source, 4),
      }),
    );
    await expect.element(measure).toBeDisabled();
    expect(app.model()).toBe("batch");
    const field = page.getByLabelText("#width Value");
    if (typing) {
      await button(/^\d+ features$/).click();
      await button("Variables").click();
      await expect.element(field).toHaveValue("48 mm");
      await userEvent.fill(field, "42 mm");
      expect(app.model()).toBe("batch");
    }
    await act(() => app.cad.set(rebuilt(withoutPreview(2), 4)));
    await expect.poll(app.model, SLOW).toBe("synced");
    if (typing) await expect.element(field).toHaveValue("42 mm");
    else await expect.element(measure).toBeEnabled();
    await act(() => app.cad.set(rebuilt(rebuiltHere(4))));
    await expect.poll(app.model, SLOW).toBe("local");
    if (typing) await expect.element(field).toHaveValue("42 mm");
  },
);

// Typing must not let the cached local file undo a worker withdrawal.
it.each(["worker drawing", "height estimate", "worker drawing with a pending milestone"])(
  "withdraws a held worker file while typing on a %s",
  async (mode) => {
    const source = withoutPreview(2, {
      partly: {
        modelId: "source",
        features: [],
        made: [],
        doubtful: [],
        leftOut: [],
        bodyPreview: true,
      },
    });
    const pending = mode === "worker drawing with a pending milestone";
    await using app = await openPanel({
      ...world,
      ...rebuilt(source, 3),
      milestones: pending ? [milestoneOf("Gears", 2)] : [],
    });
    await expect.poll(app.model, SLOW).toBe("local");
    if (pending) await button(/^Gears, a milestone/).click();
    await button(/^\d+ features$/).click();
    await button("Variables").click();
    const field = page.getByLabelText("#width Value");
    await expect.element(field).toHaveValue("60 mm");
    if (mode === "height estimate") {
      await expect.element(button("Clay view"), SLOW).toBeEnabled();
      await act(() => app.cad.set({ rebuild: { ...withEstimate(app), result: source } }));
      await expect.poll(app.model, SLOW).toBe("batch");
    }
    await userEvent.fill(field, "42 mm");
    expect(app.model()).toBe(mode === "height estimate" ? "batch" : "local");
    if (pending) {
      await act(() => app.cad.set({ milestoneShapes: { "milestone-2": rebuiltHere(2) } }));
      await expect
        .element(page.getByRole("region", { name: "Gears compared with now" }))
        .toMatchTextContent(/Press the milestone to see its own/);
    }
    await act(() => app.cad.set(rebuilt(withoutPreview(2), 3)));
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(field).toHaveValue("42 mm");
    // A requested milestone must wait until the field releases its hold.
    await act(() => app.cad.set(rebuilt(rebuiltHere(3))));
    await expect.element(field).toHaveValue("42 mm");
    await userEvent.keyboard("{Escape}");
    await expect.poll(app.model, SLOW).toBe(pending ? "milestone" : "local");
    if (!pending) expect(app.asked.at(-1)).toMatchObject({ _tag: "local", draftRevision: 3 });
  },
);
