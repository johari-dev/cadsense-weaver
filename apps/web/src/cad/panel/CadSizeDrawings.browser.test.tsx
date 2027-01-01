import { CadBatchId, OnshapeElementId, OnshapeFeatureId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  batchOf,
  CHANGES,
  draftOf,
  feature,
  milestoneOf,
  MOVED,
  rebuiltHere,
  SYNCED,
} from "../../../test/fakeCad";
import { threadWithHistory } from "../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../test/render";
import { CadModelView } from "../store/CadModelView";
import type { CadViewer } from "../viewer/cadViewerTypes";
import { type CadModelSlotProps, cadPanelSlots } from "./slots";
import {
  SLOW,
  ref,
  stuckThread,
  openPanel,
  button,
  row,
  main,
  now,
  label,
  draft,
  rebuilt,
  ready,
  merge,
  sizeDraft,
  withoutPreview,
  isSeen,
  socket,
} from "../../../test/cadShapeTest";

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

function observeLocalDrawing() {
  const { Model } = cadPanelSlots;
  const live: { viewer?: CadViewer; revision?: number; size?: string | undefined } = {};
  Object.assign(cadPanelSlots, {
    Model: (props: CadModelSlotProps) => (
      <Model {...props}>
        {(phase, viewer, facts, ...rest) => {
          if (viewer && facts?.source._tag === "local") {
            live.viewer = viewer;
            live.revision = facts.source.draftRevision;
            live.size = facts.sizes?.[0]?.expression;
          }
          return props.children(phase, viewer, facts, ...rest);
        }}
      </Model>
    ),
  });
  return { live, [Symbol.dispose]: () => void Object.assign(cadPanelSlots, { Model }) };
}

// The file can win the race with readDraft. A later receipt must not replace that file
// with Main if the same sizes survive, or retain it if those sizes were changed.
it.each(["48 mm", "36 mm"])("checks late size rows against %s after Send", async (expression) => {
  using observed = observeLocalDrawing();
  const { live } = observed;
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
  await expect.element(button("Clay view"), SLOW).toBeEnabled();
  expect(button("Measure").element()).toBeDisabled();
  expect(live.revision).toBe(4);
  expect(live.size).toBeUndefined();
  const viewer = live.viewer!;
  const picked = vi.fn();
  const stop = viewer.onSelect(picked);
  using _stop = { [Symbol.dispose]: stop };
  await page.elementLocator(viewer.canvas).click();
  // A capture answers after the worker handles the click.
  await viewer.capture();
  expect(picked).not.toHaveBeenCalled();
  await act(() => read.resolve());
  await expect.poll(() => live.size).toBe("48 mm");
  await expect.element(button("Measure")).toBeEnabled();
  // Clear the hover and selection before reading the model's center color below.
  await page.elementLocator(viewer.canvas).click({ position: { x: 8, y: 300 } });
  await expect.poll(() => picked.mock.calls.length).toBe(1);
  await viewer.capture();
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
// rebuild and while the viewer reads its file. Doubts alone are never a mismatch.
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
  await expect.element(label, SLOW).toBeInTheDocument();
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
  quiet();
});

it("keeps the local label quiet on a settled size while switching to Main", async () => {
  await using app = await openPanel({ draft: sizeDraft(3, "60 mm"), ...rebuilt(partialSize(3)) });
  await expect.poll(app.model, SLOW).toBe("local");
  const read = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => read.resolve() };
  app.waiting.for = read.promise;
  await main.click();
  await expect.poll(() => app.asked.at(-1)?._tag, SLOW).toBe("synced");
  expect(app.model()).toBe("local");
  expect(label.element().textContent).toBe("Local only");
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
  // The old file still shows 42. Neither drawing has a confirmed disagreement.
  await act(() => app.cad.set(rebuilt(withoutPreview(5))));
  expect.soft(label.element().textContent).toBe("Local only");
  await act(() => app.cad.set(rebuilt(partialSize(5, ["Belt"]))));
  await expect.element(label, SLOW).toHaveTextContent("Local only");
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
    using observed = observeLocalDrawing();
    const { live } = observed;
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
  // The canvas can paint before React mounts the tools. Check their first visible state.
  await expect.element(button("Measure"), SLOW).toBeVisible();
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
  await expect.element(button("Measure"), SLOW).toBeVisible();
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
    await expect.element(button("Measure"), SLOW).toBeVisible();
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
  expect(app.model()).toBe("local");
  expect(app.asked.at(-1)).toMatchObject({ modelId: "early", draftRevision: 5 });
  const verdict = {
    _tag: "agrees",
    draftRevision: 5,
    models: { localModelId: "early", onshapeModelId: preview.modelId },
  } as const;
  await act(() => app.cad.set({ rebuild: { ...state, partPicture, preview, verdict } }));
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
    const on = threadWithHistory(batchId, 1);
    await using app = await openPanel(
      {
        draft: shared(3, "90 mm"),
        rebuild: { result: rebuiltHere(3, "bolts"), rebuilding: null, preview },
      },
      { on, others: [stuckThread] },
    );
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    await expect.poll(app.model, SLOW).toBe("batch");
    await app.waitForSavedView("batch");
    await app.goTo(stuckThread);
    const download = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => download.resolve() };
    app.waiting.for = download.promise;
    app.waiting.of = ["batch"];
    await app.goTo(on);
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

// The server forgets its drawing when the app closes. Until it has rebuilt the draft, Main is
// neither what the user saw last nor what they are working on.
it("reopens a draft on its own last drawing, not on Main", async () => {
  const on = threadWithHistory("thread-reopened-draft", 1);
  const lastView = page.getByText("Loading the model. This is your last view of it.");
  await using app = await openPanel(
    { draft, ...rebuilt(rebuiltHere(3)) },
    { on, others: [stuckThread] },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  // Main has an older view of its own.
  await main.click();
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await app.waitForSavedView("synced");
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await app.waitForSavedView(draft.revision);
  await app.goTo(stuckThread);
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 5), ...rebuilt(null) }));
  const count = app.asked.length;
  await app.goTo(on);
  await expect.element(lastView, SLOW).toBeVisible();
  expect(app.model()).toBe("local");
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  await expect.element(main).toHaveAttribute("aria-pressed", "false");
  await act(() => app.cad.set(rebuilt(null, 5)));
  await expect.element(lastView).toBeVisible();
  // Naming changes as not drawn would be wrong of a picture that has most of them.
  expect(page.getByText(/drawn yet/).elements()).toHaveLength(0);
  expect(app.model()).toBe("local");
  await act(() => app.cad.set(rebuilt(rebuiltHere(5))));
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  expect(app.model()).toBe("local");
  expect(app.asked.slice(count).some(({ _tag }) => _tag === "synced")).toBe(false);
  await expect.element(lastView).not.toBeInTheDocument();
});

// The panel must never go back to an older robot by itself. Only the user may choose Main.
it.each(["hangs", "ends without a drawing", "names what is missing", "never starts"])(
  "keeps a reopened draft on screen until the user chooses Main (rebuild %s)",
  async (how) => {
    const on = threadWithHistory("thread-reopened-" + how.replaceAll(" ", "-"), 1);
    await using app = await openPanel(
      { draft, ...rebuilt(rebuiltHere(3)) },
      { on, others: [stuckThread] },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    await app.waitForSavedView(draft.revision);
    await app.goTo(stuckThread);
    await act(() =>
      app.cad.set({
        draft: draftOf(CHANGES, 5),
        ...rebuilt(null, how === "never starts" ? null : 5),
      }),
    );
    const count = app.asked.length;
    const isLoading = page.getByText("Loading the model. This is your last view of it.");
    const text = () => app.panel.element().textContent;
    {
      using _clock = fakeTimers();
      await app.goTo(on);
      await expect.poll(app.model, SLOW).toBe("local");
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(isLoading.elements()).toHaveLength(1);
      if (how === "ends without a drawing")
        await act(() => app.cad.set(rebuilt(withoutPreview(5))));
      if (how === "names what is missing") {
        const { source } = draft.manifest!;
        const features = [
          { featureId: OnshapeFeatureId.make("plate"), name: "Plate", drawn: false },
        ];
        const coverage = { source, features, sizes: [] };
        await act(() => app.cad.set(rebuilt(withoutPreview(5, { coverage }))));
      }
      await act(() => vi.advanceTimersByTimeAsync(120_000));
      expect(app.model()).toBe("local");
      expect(now.element()).toHaveAttribute("aria-pressed", "true");
      expect(isLoading.elements()).toHaveLength(how === "hangs" ? 1 : 0);
      if (how !== "hangs") {
        expect(text()).toContain("This is your last view of the model.");
        expect(text()).toContain(
          how === "never starts" ? "Some changes may not be visible." : "No preview of changes",
        );
        expect(text()).not.toContain("Plate");
      }
      // What the picture shows is the draft, and not the part as it is in Onshape.
      expect(text()).not.toContain("without your changes");
      expect(app.asked.slice(count).some(({ _tag }) => _tag === "synced")).toBe(false);
    }
    await main.click();
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    await expect.element(main).toHaveAttribute("aria-pressed", "true");
  },
);

it.each(["while it rebuilds", "after an answer without one"])(
  "replaces a reopened draft's last view with a drawing that comes minutes later, %s",
  async (when) => {
    const on = threadWithHistory("thread-late-" + when.split(" ")[0], 1);
    await using app = await openPanel(
      { draft, ...rebuilt(rebuiltHere(3)) },
      { on, others: [stuckThread] },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    await app.waitForSavedView(draft.revision);
    await app.goTo(stuckThread);
    await act(() => app.cad.set({ draft: draftOf(CHANGES, 5), ...rebuilt(null, 5) }));
    const count = app.asked.length;
    {
      using _clock = fakeTimers();
      await app.goTo(on);
      await expect.poll(app.model, SLOW).toBe("local");
      if (when.startsWith("after")) await act(() => app.cad.set(rebuilt(withoutPreview(5))));
      await act(() => vi.advanceTimersByTimeAsync(600_000));
    }
    expect(app.model()).toBe("local");
    await expect.element(button("Measure")).not.toBeInTheDocument();
    await act(() => app.cad.set(rebuilt(rebuiltHere(5))));
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    expect(app.model()).toBe("local");
    expect(app.asked.slice(count)).toMatchObject([{ _tag: "local", draftRevision: 5 }]);
  },
);

it("says that it reconnects over a reopened draft's last view, and not that it loads", async () => {
  const on = threadWithHistory("thread-reopened-offline", 1);
  await using app = await openPanel(
    { draft, ...rebuilt(rebuiltHere(3)) },
    { on, others: [stuckThread] },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await app.waitForSavedView(draft.revision);
  await app.goTo(stuckThread);
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 5), ...rebuilt(null, 5) }));
  await app.goTo(on);
  const isLoading = page.getByText("Loading the model. This is your last view of it.");
  await expect.element(isLoading, SLOW).toBeVisible();
  const network = Promise.withResolvers<void>();
  using _network = { [Symbol.dispose]: () => network.resolve() };
  await act(() => socket.drop(network.promise));
  const offline = app.panel.getByText("Reconnecting... This is your last view of the model.");
  await expect.element(offline, SLOW).toBeVisible();
  expect(isLoading.elements()).toHaveLength(0);
  expect(app.model()).toBe("local");
  // It connects again by itself, and then goes on where it was.
  await act(() => network.resolve());
  await expect.element(isLoading, SLOW).toBeVisible();
  await main.click();
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
});

it("does not call Main the last view of a draft that it stands in for", async () => {
  const on = threadWithHistory("thread-reopened-on-main", 1);
  await using app = await openPanel({ draft: draftOf([], 1) }, { on, others: [stuckThread] });
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await app.waitForSavedView("synced");
  await app.goTo(stuckThread);
  const download = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => download.resolve() };
  app.waiting.for = download.promise;
  await act(() => app.cad.set({ draft, ...rebuilt(null, 3) }));
  await app.goTo(on);
  await expect.element(page.getByText("Loading the model", { exact: true }), SLOW).toBeVisible();
  expect(page.getByText(/your last view/).elements()).toHaveLength(0);
});

// Resizing briefly adds an identical canvas over the interactive one.
async function clickCanvas(viewer: CadViewer) {
  viewer.canvas.dataset.testid = "interactive-model";
  try {
    await page.getByTestId("interactive-model").click();
    await viewer.capture();
  } finally {
    delete viewer.canvas.dataset.testid;
  }
}

// A saved size holds its text while the server rereads the draft. That wait must not
// hold back its picture, enable picks on a different revision, or discard later typing.
it.each([
  "ready",
  "repeat",
  "newer edit",
  "measuring",
  "two saves",
  "superseded",
  "later typing",
  "restoring",
  "section",
  "milestone",
])("shows a committed size before readDraft returns (%s)", async (order) => {
  const initial = sizeDraft(3, "48 mm");
  const sizes = {
    elementId: initial.variableChanges[0]!.elementId,
    name: "Sizes",
    variables: [{ name: "width", type: "LENGTH", expression: "36 mm", value: "0.036 meter" }],
  };
  const draft = {
    ...initial,
    variableStudios: [sizes],
    variableTables: [
      { variableStudioReference: { referenceElementId: sizes.elementId }, ...sizes },
    ],
  };
  using observed = observeLocalDrawing();
  const { live } = observed;
  await using app = await openPanel(
    { draft, ...rebuilt(rebuiltHere(3)) },
    {
      on: threadWithHistory("committed-size-" + order, 1),
    },
  );
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await button(/^\d+ features$/).click();
  await button("Variables").click();
  const field = page.getByLabelText("#width Value");
  await expect.element(field).toHaveValue("48 mm");
  const read = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => read.resolve() };
  app.cad.holdDrafts(read.promise);
  if (order === "measuring") await button("Measure").click();
  if (order === "section") {
    await button("Section").click();
    await button("Cut across Y").click();
  }
  await userEvent.fill(field, order === "restoring" ? "36 mm" : "60 mm");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => app.cad.draft()?.revision).toBe(4);
  if (order === "restoring") {
    // The server drops a size change when it matches the original again.
    await act(() =>
      app.cad.set({
        draft: { ...draft, revision: 4, variableChanges: [] },
        ...rebuilt(null, 4),
      }),
    );
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(button("Clay view"), SLOW).toBeEnabled();
    expect(button("Measure").element()).toBeDisabled();
    await userEvent.fill(field, "55 mm");
    await act(() => app.cad.set(rebuilt(null)));
    expect(button("Measure").element()).toBeDisabled();
    expect(button("Section").element()).toBeDisabled();
    expect(page.getByText(/does not show your changes yet/).elements()).toHaveLength(0);
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => app.cad.draft()?.revision).toBe(5);
    await act(() => app.cad.set(rebuilt(null, 5)));
    expect(button("Measure").element()).toBeDisabled();
    expect(button("Section").element()).toBeDisabled();
    expect(button("Add fillet").element()).toHaveAttribute("aria-disabled", "true");
    read.resolve();
    await expect.element(button("Measure")).toBeEnabled();
    expect(field.element()).toHaveValue("55 mm");
    return;
  }
  const viewer = live.viewer!;
  const verifyNoPick = async () => {
    const picked = vi.fn();
    using _off = { [Symbol.dispose]: viewer.onSelect(picked) };
    await clickCanvas(viewer);
    expect(picked).not.toHaveBeenCalled();
  };
  const saveAgain = async (finishFirst?: () => Promise<void>) => {
    await userEvent.fill(field, "42 mm");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => app.cad.draft()?.revision).toBe(5);
    expect(button("Measure").element()).toBeDisabled();
    const second = Promise.withResolvers<void>();
    using _finish = { [Symbol.dispose]: () => second.resolve() };
    app.waiting.of = ["local"];
    app.waiting.for = second.promise;
    await act(() => app.cad.set(rebuilt(rebuiltHere(5))));
    await expect.poll(() => app.asked.at(-1)).toMatchObject({ draftRevision: 5 });
    await finishFirst?.();
    await verifyNoPick();
    second.resolve();
    await expect.element(button("Clay view"), SLOW).toBeEnabled();
    expect(button("Measure").element()).toBeDisabled();
  };
  if (order === "superseded") {
    const pending = Promise.withResolvers<void>();
    using _finish = { [Symbol.dispose]: () => pending.resolve() };
    const show = viewer.show.bind(viewer);
    using swap = vi.spyOn(viewer, "show").mockImplementationOnce(async (...args) => {
      await pending.promise;
      return show(...args);
    });
    await act(() => app.cad.set(rebuilt(rebuiltHere(4))));
    await expect.poll(() => swap.mock.calls.length, SLOW).toBe(1);
    await saveAgain(async () => {
      pending.resolve();
      await swap.mock.results[0]!.value;
    });
    read.resolve();
    await expect.element(button("Measure")).toBeEnabled();
    return;
  }
  const result = order === "repeat" || order === "milestone" ? partialSize(4) : rebuiltHere(4);
  await act(() => app.cad.set(rebuilt(result)));
  if (order === "measuring") {
    expect(button("Measure").element()).toHaveAttribute("aria-pressed", "true");
    expect(app.asked.at(-1)).toMatchObject({ draftRevision: 3 });
    read.resolve();
    await expect.element(field).toHaveAttribute("data-saved");
    await button("Measure").click();
  }
  // The writer gives up on the missing text after five seconds. The request must precede that.
  await expect
    .poll(() => app.asked.at(-1), { timeout: 2500 })
    .toMatchObject({ _tag: "local", draftRevision: 4 });
  await expect.element(button("Clay view"), SLOW).toBeEnabled();
  expect(field.element()).toHaveValue("60 mm");
  if (order === "measuring") return;
  if (order === "section") {
    const direction = button("Cut across Y");
    expect(direction.element()).toHaveAttribute("aria-disabled", "true");
    read.resolve();
    await expect.element(direction).toHaveAttribute("aria-disabled", "false");
    expect(direction.element()).toHaveAttribute("aria-pressed", "true");
    return;
  }
  expect(field.element()).not.toHaveAttribute("data-saved");
  expect(button("Measure").element()).toBeDisabled();
  expect(button("Section").element()).toBeDisabled();
  expect(button("Add fillet").element()).toHaveAttribute("aria-disabled", "true");
  expect(now.element()).toHaveAttribute("aria-pressed", "true");
  expect(
    page.getByText(/Without your latest changes|does not show your changes yet/).elements(),
  ).toHaveLength(0);
  const warning = page.getByText(/parts may be out of date/);
  expect(warning.elements()).toHaveLength(0);
  if (order === "ready")
    await app.panel.screenshot({ path: "__screenshots__/cad-panel/committed-size.png" });
  if (order === "milestone") {
    const file = Promise.withResolvers<void>();
    using _finish = { [Symbol.dispose]: () => file.resolve() };
    app.waiting.of = ["milestone"];
    app.waiting.for = file.promise;
    await act(() =>
      app.cad.set({
        milestones: [milestoneOf("Gears", 2)],
        milestoneShapes: { "milestone-2": rebuiltHere(2) },
      }),
    );
    await button(/^Gears, a milestone/).click();
    await expect.poll(() => app.asked.at(-1)?._tag).toBe("milestone");
    expect(warning.elements()).toHaveLength(0);
    await verifyNoPick();
    file.resolve();
    await expect.poll(app.model, SLOW).toBe("milestone");
    return;
  }
  if (order === "two saves") await saveAgain();
  if (order === "later typing") await userEvent.fill(field, "55 mm");
  if (order === "newer edit" || order === "later typing") {
    await act(() =>
      app.cad.set({
        draft: { ...draft, revision: 5, variableChanges: sizeDraft(5, "42 mm").variableChanges },
        ...rebuilt(rebuiltHere(5)),
      }),
    );
    if (order === "later typing") {
      expect(app.asked.at(-1)).toMatchObject({ draftRevision: 4 });
      expect(field.element()).toHaveValue("55 mm");
      await userEvent.keyboard("{Escape}");
    }
    await expect.poll(() => app.asked.at(-1)).toMatchObject({ draftRevision: 5 });
    await expect.element(button("Clay view"), SLOW).toBeEnabled();
    expect(button("Measure").element()).toBeDisabled();
  }
  read.resolve();
  if (order === "repeat") await expect.element(warning.first()).not.toBeInTheDocument();
  await expect
    .element(field)
    .toHaveValue(order === "ready" || order === "repeat" ? "60 mm" : "42 mm");
  await expect.element(field).toHaveAttribute("data-saved");
  await expect.element(button("Measure")).toBeEnabled();
  await expect.element(button("Section")).toBeEnabled();
});

// The worker is shared. Neither pausing nor closing a panel should change the
// selection mode of the panel that has taken its canvas.
it("leaves picking to the popped-out panel when the original pauses and closes", async () => {
  using observed = observeLocalDrawing();
  await using app = await openPanel(
    { draft: sizeDraft(3, "48 mm"), ...rebuilt(rebuiltHere(3)) },
    { on: threadWithHistory("original-size", 1) },
  );
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  const viewer = observed.live.viewer!;
  const ready = Promise.withResolvers<CadViewer>();
  await using popout = await render(
    <div className="fixed inset-0 z-50">
      <CadModelView
        visible
        threadRef={ref}
        source={{ _tag: "local", draftRevision: 4, modelId: "other-size" }}
        revision="4"
        facts={null}
      >
        {(_, active) => {
          if (active) ready.resolve(active);
          return null;
        }}
      </CadModelView>
    </div>,
  );
  expect(await ready.promise).toBe(viewer);
  expect(popout.container.contains(viewer.canvas)).toBe(true);
  const picked = vi.fn();
  using _off = { [Symbol.dispose]: viewer.onSelect(picked) };
  const click = async () => {
    await clickCanvas(viewer);
  };
  await click();
  expect.soft(picked).toHaveBeenCalled();
  picked.mockClear();
  viewer.setPickMode("none");
  await app[Symbol.asyncDispose]();
  await click();
  expect(picked).not.toHaveBeenCalled();
});

// Send clears the copy before readDraft returns. The receipt can then
// disappear before the refreshed Main file has finished downloading.
it.each(["same", "probable", "restored", "different", "omitted", "missing"])(
  "checks the displayed size during Send refresh (%s)",
  async (value) => {
    const sent = sizeDraft(3, "60 mm");
    const matches = value === "same" || value === "probable" || value === "restored";
    // The recorded local size has mapped parts and some doubts, but no
    // omitted edits. A real omission still needs the warning and refresh.
    const partial = partialSize(3);
    const result =
      value === "same" || value === "different"
        ? rebuiltHere(3)
        : {
            ...partial,
            partly: {
              ...partial.partly!,
              ...(value !== "omitted" && { level: "probable" as const }),
              leftOut: value === "omitted" ? rebuiltHere(3, "outline").leftOut : [],
              ...(value === "missing" && { missesParts: true as const }),
            },
          };
    // Undo before the first merge leaves a queued Send with the original
    // file. No bodies were rebuilt, and the branch preview has finished.
    const drawing =
      value === "restored"
        ? {
            rebuild: {
              ...rebuilt(withoutPreview(3)).rebuild,
              partPicture: {
                source: sent.manifest!.source,
                result: withoutPreview(3, {
                  partly: {
                    modelId: "original",
                    features: [],
                    made: [],
                    leftOut: [],
                    doubtful: partial.partly!.doubtful,
                  },
                }),
              },
            },
          }
        : rebuilt(result);
    const fields = {
      plan: { ...ready.plan, operations: [], variableChanges: sent.variableChanges },
      agreed: {},
      branchWorkspaceId: null,
    };
    await using app = await openPanel(
      {
        draft: value === "different" ? sizeDraft(3, "48 mm") : sent,
        batch: batchOf({ _tag: "checking" }, fields),
        ...drawing,
      },
      { on: threadWithHistory("size-send-refresh-" + value, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    if (value === "restored") {
      expect.soft(page.getByText(/parts may be out of date/).elements()).toHaveLength(0);
    }
    const rows = Promise.withResolvers<void>();
    const file = Promise.withResolvers<void>();
    using _release = {
      [Symbol.dispose]: () => {
        rows.resolve();
        file.resolve();
      },
    };
    using _clock = fakeTimers();
    app.cad.holdDrafts(rows.promise);
    app.waiting.for = file.promise;
    const receipt = batchOf({ _tag: "merged", ...merge }, fields);
    await act(() => app.cad.set({ batch: { ...receipt, finishing: "updating" } }));
    await act(() =>
      app.cad.set({
        draft: { ...draftOf([], 4, MOVED), historySince: 4 },
        shapeStoredAt: null,
        ...rebuilt(null),
      }),
    );
    expect(app.model()).toBe("local");
    expect(button("In Onshape").element()).toBeVisible();
    if (value === "restored") {
      expect
        .soft(page.getByText(/Without your latest changes|parts may be out of date/).elements())
        .toHaveLength(0);
    }
    expect
      .soft(page.getByText("The model does not show your changes yet.").elements())
      .toHaveLength(matches ? 0 : 1);
    await act(() => rows.resolve());
    await act(() => app.cad.set({ batch: receipt }));
    await act(() => vi.advanceTimersByTime(4100));
    await expect.element(button("In Onshape")).not.toBeInTheDocument();
    await act(() => app.cad.set({ shapeModelId: "synced", shapeStoredAt: "2026-03-19T00:00:00Z" }));
    await expect.poll(() => app.asked.at(-1)?._tag).toBe("synced");
    await act(() => vi.advanceTimersByTime(600));
    expect(app.model()).toBe("local");
    expect(page.getByText("Loading the model", { exact: true }).elements()).toHaveLength(
      matches ? 0 : 1,
    );
    file.resolve();
    await expect.poll(app.model, SLOW).toBe("synced");
  },
);

// A Send may finish before Main's file arrives. The rebuild and the copy
// can invalidate the old draft in either order, even after another save.
it.each([
  ["empty", true, true],
  ["empty", false, false],
  ["new size", true, true],
  ["new size", true, false],
  ["new size", false, true],
  ["new size", false, false],
  ["failed sync", true, true],
  ["90 second sync", true, true],
  ["slow empty draft", true, false],
  ["stalled sync", true, true],
  ["open Measure", true, true],
  ["another save", true, true],
  ["second Send", true, true],
  ["second Send", false, true],
  ["another Main", true, true],
  ["unchecked merge", true, true],
  ["withdrawn", true, true],
  ["rejected", true, true],
  ["new drawing", true, false],
  ["missing file with empty draft", true, false],
  ["missing file", true, false],
] as const)(
  "waits for Main after sending a deletion (%s, named %s, rebuild clears first %s)",
  async (mode, named, clearFirst) => {
    const mirror = feature("mirror", "mirror", "Mirror bracket");
    const remove = feature("remove", "deleteBodies", "Delete wheel");
    const base = sizeDraft(5, "60 mm");
    const look = { madeBy: base.baseFeatures[1]!.featureId, nth: 0, name: "Side" };
    const operations = [
      { _tag: "delete-feature", featureId: mirror.featureId },
      { _tag: "add-feature", feature: remove, afterFeatureId: base.baseFeatures.at(-1)!.featureId },
    ] as const;
    const workingFeatures = [...base.workingFeatures, remove];
    const sent = {
      ...base,
      baseFeatures: [...base.baseFeatures, mirror],
      workingFeatures,
      operations,
      partLooks: named
        ? [{ ...look, given: { count: 1, min: [0, 0, 0] as const, max: [1, 1, 1] as const } }]
        : [],
    };
    const drawing = (revision: number) =>
      rebuilt(
        withoutPreview(revision, {
          leftOut: [],
          partly: {
            modelId: "drawn-" + revision,
            made: [{ partId: "plate", name: "Side" }],
            doubtful: [],
            features: [],
            leftOut: [],
            level: "probable",
          },
          coverage: {
            source: sent.manifest!.source,
            features: [
              { featureId: mirror.featureId, name: mirror.name, drawn: true },
              { featureId: remove.featureId, name: remove.name, drawn: true, unchecked: true },
            ],
            sizes: [{ ...sent.variableChanges[0]!, drawn: true }],
          },
        }),
      );
    const plan = {
      ...ready.plan,
      draftRevision: 5,
      operations,
      variableChanges: sent.variableChanges,
      partLooks: sent.partLooks,
    };
    const fields = { plan, agreed: {}, branchWorkspaceId: null };
    using observed = observeLocalDrawing();
    await using app = await openPanel(
      { draft: sent, ...drawing(5) },
      {
        on: threadWithHistory(`mixed-send-${mode.replaceAll(" ", "-")}-${named}-${clearFirst}`, 1),
      },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    await act(() => app.cad.set({ batch: batchOf({ _tag: "checking" }, fields) }));
    const edited =
      mode !== "empty" && mode !== "slow empty draft" && mode !== "missing file with empty draft";
    const later = sizeDraft(6, "72 mm");
    if (edited) {
      await act(() =>
        app.cad.set({
          draft: { ...sent, revision: 6, variableChanges: later.variableChanges },
          ...drawing(6),
        }),
      );
      await expect.poll(() => observed.live.revision, SLOW).toBe(6);
    }
    const count = app.asked.length;
    const lastView = page.getByText("Loading the model. This is your last view of it.");
    const receipt = batchOf({ _tag: "merged", ...merge }, fields);
    const still = page.getByText("Still loading the new model. This is your last view of it.");
    const checkHolding = (slow = false) => {
      expect((slow ? still : lastView).elements(), "the last drawing is labelled").toHaveLength(1);
      expect(app.model()).toBe("local");
      expect(app.asked.slice(count)).toEqual([]);
      expect(button("Measure").element()).toBeDisabled();
      expect(button("Circle an area to ask about").element()).toBeDisabled();
      expect(button("Section").element()).toBeDisabled();
      expect(button("Measure").element()).toHaveAttribute("aria-pressed", "false");
    };
    if (mode === "open Measure") {
      await button("Measure").click();
      await expect.element(button("Measure")).toHaveAttribute("aria-pressed", "true");
    }
    const slow = mode === "90 second sync" || mode === "slow empty draft";
    using _clock = slow || mode === "stalled sync" ? fakeTimers() : null;
    await act(() => app.cad.set({ batch: { ...receipt, finishing: "updating" } }));
    if (clearFirst) {
      await act(() => app.cad.set(rebuilt(null)));
      checkHolding();
    }
    if (mode === "unchecked merge") {
      await act(() =>
        app.cad.set({ batch: batchOf({ _tag: "merged", ...merge, unchecked: true }, fields) }),
      );
      await expect.poll(app.model, SLOW).toBe("synced");
      await expect.element(lastView).not.toBeInTheDocument();
      return;
    }
    if (mode === "withdrawn" || mode === "rejected") {
      await act(() =>
        app.cad.set(
          mode === "withdrawn"
            ? rebuilt(withoutPreview(6))
            : {
                rebuild: {
                  rebuilding: null,
                  result: null,
                  preview: { _tag: "failed", draftRevision: 6, problems: [] },
                },
              },
        ),
      );
      await expect.poll(app.model, SLOW).toBe("synced");
      await expect.element(lastView).not.toBeInTheDocument();
      return;
    }
    if (mode === "another save") {
      await act(() =>
        app.cad.set({
          draft: { ...sent, revision: 7, variableChanges: sizeDraft(7, "84 mm").variableChanges },
          ...rebuilt(null, 7),
        }),
      );
      checkHolding();
      await act(() => app.cad.set(rebuilt(rebuiltHere(7))));
      await expect.poll(() => observed.live.revision, SLOW).toBe(7);
      await expect.element(lastView).not.toBeInTheDocument();
      return;
    }
    if (mode === "stalled sync") {
      await act(() => vi.advanceTimersByTimeAsync(301_000));
      expect(document.body.innerText).toContain(
        "The new model could not be loaded. This is your last view of it.",
      );
      expect(app.model()).toBe("local");
      expect(button("Measure").element()).toBeDisabled();
      return;
    }
    if (mode === "90 second sync") {
      await act(() => vi.advanceTimersByTimeAsync(45_000));
      checkHolding(true);
    }
    if (mode === "failed sync") {
      await act(() => app.cad.set({ batch: receipt }));
      await expect.poll(app.model, SLOW).toBe("synced");
      await expect.element(lastView).not.toBeInTheDocument();
      await expect
        .poll(() => document.body.innerText, SLOW)
        .toMatch(
          /This model is from before the merge.\s*Parts removed by “Delete wheel” are still visible./,
        );
      expect(button("Measure").element()).toBeDisabled();
      return;
    }
    app.synced.isThere = false;
    const version = mode === "another Main" ? ready.checkedBranch! : MOVED;
    const next = {
      ...(edited ? sizeDraft(7, "72 mm", version) : draftOf([], 6, version)),
      historySince: 6,
      baseFeatures: workingFeatures,
      workingFeatures,
    };
    await act(() =>
      app.cad.set({ draft: next, syncing: true, readingShapeOnly: true, shapeStoredAt: null }),
    );
    if (!clearFirst) await act(() => app.cad.set(rebuilt(null)));
    if (mode === "another Main") {
      await expect
        .poll(() => app.asked.at(-1), SLOW)
        .toMatchObject({ _tag: "synced", base: { microversionId: version } });
      await expect.element(lastView).not.toBeInTheDocument();
      return;
    }
    if (slow) {
      await act(() => vi.advanceTimersByTimeAsync(mode === "90 second sync" ? 45_000 : 90_000));
      vi.useRealTimers();
    }
    checkHolding(slow);
    if (mode === "second Send") {
      const again = {
        batchId: CadBatchId.make("again"),
        plan: {
          ...ready.plan,
          source: next.manifest!.source,
          draftRevision: 7,
          operations: [],
          variableChanges: next.variableChanges,
        },
        checkedAgainst: MOVED,
        ...(named && { agreed: {} }),
      };
      await act(() => app.cad.set({ batch: batchOf({ _tag: "checking" }, again) }));
      checkHolding();
    }
    if (mode === "new drawing" || mode === "second Send") {
      await act(() => app.cad.set(rebuilt(rebuiltHere(7))));
      await expect.poll(() => observed.live.revision, SLOW).toBe(7);
      await expect.element(lastView).not.toBeInTheDocument();
      expect(app.asked.slice(count)).toMatchObject([{ _tag: "local", draftRevision: 7 }]);
      return;
    }
    if (mode === "missing file" || mode === "missing file with empty draft") {
      await act(() => app.cad.set({ batch: receipt, syncing: false, readingShapeOnly: false }));
      await expect.element(lastView).not.toBeInTheDocument();
      if (edited) {
        await expect.element(page.getByText("There is no model to show yet.")).toBeVisible();
      } else {
        await expect.poll(app.model, SLOW).toBe("local");
        expect(app.asked.slice(count)).toEqual([]);
      }
      return;
    }
    app.synced.isThere = true;
    const download = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => download.resolve() };
    app.waiting.for = download.promise;
    await act(() =>
      app.cad.set({
        batch: receipt,
        shapeStoredAt: "2026-03-18T09:00:00.000Z",
        shapeModelId: "new",
        syncing: false,
        readingShapeOnly: false,
      }),
    );
    await expect
      .poll(() => app.asked.at(-1), SLOW)
      .toMatchObject({ _tag: "synced", base: { microversionId: MOVED } });
    expect(app.model()).toBe("local");
    expect((slow ? still : lastView).elements(), "last view during download").toHaveLength(1);
    download.resolve();
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(lastView).not.toBeInTheDocument();
    await expect.element(still).not.toBeInTheDocument();
    if (edited) {
      await expect.element(page.getByText("“width” isn’t drawn yet.")).toBeVisible();
      await act(() => app.cad.set(rebuilt(rebuiltHere(7))));
      await expect.poll(app.model, SLOW).toBe("local");
      await expect.element(button("Measure"), SLOW).toBeEnabled();
    }
  },
);
