import { cadPanelSlots, type CadModelSlotProps } from "./slots";
import type { CadViewer } from "../viewer/cadViewerTypes";
import { OnshapeFeatureId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { batchOf, CHANGES, draftOf, MOVED, problem, rebuiltHere } from "../../../test/fakeCad";
import { threadWithHistory } from "../../../test/fakeEnvironment";
import { act, fakeTimers } from "../../../test/render";
import { applyOperations } from "../edit/cadFeatures";
import {
  button,
  draft,
  main,
  now,
  openPanel,
  ready,
  row,
  sizeDraft,
  SLOW,
  withoutPreview,
} from "../../../test/cadShapeTest";

// An old revision, a different pair of files, an unavailable check or the old
// frame during download must never speak for this edit. An undrawn edit must
// not appear done just because there was a local file.
const source = draft.manifest!.source;
const feature = { featureId: OnshapeFeatureId.make("hole-4"), name: "Hole 4", drawn: true };
const coverage = { source, features: [feature], sizes: [] };
const result = rebuiltHere(3, null, { coverage });
const preview = {
  _tag: "ready",
  draftRevision: 3,
  modelId: "exact",
  batchId: ready.batchId,
  featureIds: {},
} as const;
const models = { localModelId: result.modelId!, onshapeModelId: preview.modelId };
const differs = {
  _tag: "disagrees",
  draftRevision: 3,
  causes: [{ _tag: "different", name: "Plate", partId: "plate", off: 0.02 }],
  models,
} as const;
const rebuild = { result, rebuilding: null };
const show = button("Show Onshape’s shape");
const noticeDetails = page.getByRole("dialog", { name: "Notice details" });
const noticeHeadings = () =>
  noticeDetails
    .getByRole("heading")
    .elements()
    .map((heading) => heading.textContent);
const uncertain =
  /not checked|out of date|exact shape|Checking in Onshape|Some changes may not|Loading the model/i;

it.each(["same", "different", "missing", "extra"] as const)(
  "keeps the painted local result through a background check (%s)",
  async (kind) => {
    await using app = await openPanel(
      { draft, rebuild },
      { on: threadWithHistory("compared-" + kind, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    for (const check of [
      { preview: { _tag: "building", draftRevision: 3 } },
      { preview: { _tag: "unavailable", draftRevision: 3, reason: "offline" } },
      { preview },
      { preview, verdict: { ...differs, draftRevision: 2 } },
      { preview, verdict: { ...differs, models: { ...models, localModelId: "old" } } },
      { preview, verdict: { ...differs, models: { ...models, onshapeModelId: "old" } } },
    ] as const) {
      await act(() => app.cad.set({ rebuild: { ...rebuild, ...check } }));
      expect(app.panel.element().textContent).not.toMatch(uncertain);
      expect(show.elements()).toHaveLength(0);
      expect(app.asked.map((s) => s._tag)).toEqual(["local"]);
    }
    const file = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => file.resolve() };
    app.waiting.of = ["batch"];
    app.waiting.for = file.promise;
    if (kind === "same") {
      await act(() =>
        app.cad.set({
          rebuild: { ...rebuild, preview, verdict: { _tag: "agrees", draftRevision: 3, models } },
        }),
      );
      await expect.poll(() => app.asked.at(-1)?._tag).toBe("batch");
      expect(app.panel.element().textContent).not.toMatch(uncertain);
      expect(show.elements()).toHaveLength(0);
    } else {
      const verdict = { ...differs, causes: [{ ...differs.causes[0], _tag: kind }] };
      await act(() => app.cad.set({ rebuild: { ...rebuild, preview, verdict } }));
      await expect.element(show).toBeEnabled();
      expect(app.asked.map((s) => s._tag)).toEqual(["local"]);
      await expect.element(page.getByText("Onshape built “Plate” differently.")).toBeVisible();
      if (kind === "different")
        await app.panel.screenshot({ path: "__screenshots__/cad-panel/studio-difference.png" });
      await show.click();
    }
    expect(app.model()).toBe("local");
    file.resolve();
    await expect.poll(app.model, SLOW).toBe("batch");
    await expect.element(show, SLOW).not.toBeInTheDocument();
    await act(() =>
      app.cad.set({
        draft: { ...draft, revision: 4 },
        rebuild: { result: rebuiltHere(4), rebuilding: null, preview, verdict: differs },
      }),
    );
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(show, SLOW).not.toBeInTheDocument();
    expect(app.cad.calls).toEqual([]);
  },
);

it("names a confirmed feature failure even when there is no Onshape file", async () => {
  await using app = await openPanel({ draft, rebuild });
  await expect.poll(app.model, SLOW).toBe("local");
  const failure = problem({ name: "Fillet 3" });
  const refusal = {
    preview: { _tag: "failed", draftRevision: 3, problems: [failure] },
    verdict: {
      _tag: "disagrees",
      draftRevision: 3,
      causes: [{ _tag: "failed", problem: failure }],
    },
  } as const;
  const message = page.getByText("Onshape couldn’t build “Fillet 3”.");
  const empty = { source, features: [], sizes: [] };
  for (const drawing of [
    rebuiltHere(3, null, { coverage: { ...empty, source: { ...source, microversionId: MOVED } } }),
    rebuiltHere(3, null, { coverage: empty }),
    rebuiltHere(3),
    result,
  ]) {
    await act(() => app.cad.set({ rebuild: { ...rebuild, result: drawing, ...refusal } }));
    if (drawing.coverage?.source.microversionId === MOVED) {
      await expect.element(message).not.toBeInTheDocument();
    } else {
      await expect.element(message).toBeVisible();
    }
    expect(show.elements()).toHaveLength(0);
    expect(app.model()).toBe("local");
  }
  const partial = { ...preview, _tag: "partial", omitted: 1 } as const;
  await act(() =>
    app.cad.set({ rebuild: { ...rebuild, ...refusal, preview: { ...refusal.preview, partial } } }),
  );
  await expect.element(show).toBeEnabled();
  expect(app.model()).toBe("local");
  await show.click();
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect.element(message).toBeVisible();
});

it("retains a local size with no proven omissions until the comparison is known", async () => {
  const drawing = withoutPreview(3, {
    partly: {
      modelId: "drawn",
      made: [{ partId: "plate", name: "Plate" }],
      doubtful: [{ partId: "bolt", name: "Bolt" }],
      features: [],
      leftOut: [],
      level: "probable",
    },
  });
  await using app = await openPanel(
    { draft: sizeDraft(3, "48 mm"), rebuild: { result: drawing, rebuilding: null } },
    { on: threadWithHistory("unknown-coverage", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  await act(() => app.cad.set({ rebuild: { result: drawing, rebuilding: null, preview } }));
  await expect.element(now).toHaveAttribute("aria-pressed", "true");
  expect(app.asked.map((s) => s._tag)).toEqual(["local"]);
  await act(() =>
    app.cad.set({
      rebuild: {
        result: drawing,
        rebuilding: null,
        preview,
        verdict: { _tag: "agrees", draftRevision: 3, models: { ...models, localModelId: "drawn" } },
      },
    }),
  );
  await expect.poll(app.model, SLOW).toBe("batch");
});

it("names only the unapplied appearance on an otherwise drawn draft", async () => {
  const madeBy = feature.featureId;
  const looks = [
    { madeBy, nth: 0, name: "Left plate", drawn: true },
    { madeBy, nth: 1, name: "Right plate", drawn: false },
  ];
  const partLooks = looks.map(({ madeBy, nth, name }) => ({
    madeBy,
    nth,
    name,
    given: { count: 2, min: [0, 0, 0] as const, max: [1, 1, 1] as const },
  }));
  await using app = await openPanel(
    {
      draft: { ...draft, partLooks },
      rebuild: { ...rebuild, result: { ...result, coverage: { ...coverage, looks } } },
    },
    { on: threadWithHistory("missing-name", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  await expect
    .element(page.getByText("“Right plate” can’t be drawn here yet."), SLOW)
    .toBeVisible();
  expect(app.panel.element().textContent).not.toContain("“Left plate”");
  await act(() =>
    app.cad.set({
      rebuild: { ...rebuild, result: { ...result, coverage: { ...coverage, looks } }, preview },
    }),
  );
  expect(app.asked.map((s) => s._tag)).toEqual(["local"]);
  expect(app.model()).toBe("local");
});

it("shows the size estimate after a part was renamed", async () => {
  const changed = sizeDraft(3, "60 mm");
  const look = { madeBy: changed.workingFeatures[0]!.featureId, nth: 0, name: "Mount" };
  const partLooks = [
    { ...look, given: { count: 1, min: [0, 0, 0] as const, max: [1, 1, 1] as const } },
  ];
  const building = { rebuilding: 3, result: null };
  await using app = await openPanel(
    {
      draft: { ...changed, partLooks },
      shapeModelId: "synced",
      rebuild: building,
    },
    { on: threadWithHistory("named-estimate", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("synced");
  const estimate = {
    source: changed.manifest!.source,
    draftRevision: 3,
    baseModelId: "synced",
    modelId: "quick",
    ...app.temporaryFile,
    coverage: {
      source: changed.manifest!.source,
      features: [],
      sizes: [{ ...changed.variableChanges[0]!, drawn: true }],
      looks: [{ ...look, drawn: true }],
    },
  };
  await act(() => app.cad.set({ rebuild: { ...building, estimate } }));
  await expect.poll(app.model, SLOW).toBe("batch");
  expect(button("Measure").element()).toBeDisabled();
});

it.each(["feature", "size"] as const)(
  "names the undrawn %s immediately and keeps the notice up until it paints",
  async (kind) => {
    const size = sizeDraft(3, "48 mm").variableChanges[0]!;
    const mixed = { ...draft, variableChanges: [size] };
    const gap = {
      source,
      features: [{ ...feature, drawn: kind !== "feature" }],
      sizes: [{ ...size, drawn: kind !== "size" }],
    };
    const drawing = withoutPreview(3, { coverage: gap });
    const waiting = { rebuilding: null, result: drawing };
    await using app = await openPanel(
      {
        draft: mixed,
        rebuild: {
          ...waiting,
          result: {
            ...drawing,
            coverage: { ...gap, source: { ...source, microversionId: MOVED } },
          },
        },
      },
      { on: threadWithHistory("undrawn-" + kind, 1) },
    );
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    await expect.poll(app.model, SLOW).toBe("synced");
    const title = page.getByText(
      "“" + (kind === "feature" ? "Hole 4" : "width") + "” can’t be drawn here yet.",
    );
    expect(title.elements()).toHaveLength(0);
    await act(() => app.cad.set({ rebuild: waiting }));
    await expect.element(title).toBeVisible();
    const file = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => file.resolve() };
    app.waiting.of = ["batch"];
    app.waiting.for = file.promise;
    await act(() => app.cad.set({ rebuild: { ...waiting, preview } }));
    await expect.poll(() => app.asked.at(-1)?._tag).toBe("batch");
    expect(title.element()).toBeVisible();
    file.resolve();
    await expect.poll(app.model, SLOW).toBe("batch");
    await expect.element(title).not.toBeInTheDocument();
  },
);

it("shows a mixed estimate for a feature and a size only on the right base", async () => {
  const mixed = { ...sizeDraft(3, "48 mm"), operations: CHANGES };
  await using app = await openPanel(
    {
      draft: mixed,
      shapeModelId: "synced",
      rebuild: { rebuilding: 3, result: null },
    },
    { on: threadWithHistory("mixed-estimate", 1) },
  );
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await expect.poll(app.model, SLOW).toBe("synced");
  const estimate = {
    source,
    draftRevision: 3,
    baseModelId: "synced",
    modelId: "combined",
    ...app.temporaryFile,
  };
  await act(() => app.cad.set({ rebuild: { rebuilding: 3, result: null, estimate } }));
  await expect.poll(app.model, SLOW).toBe("batch");
  expect(button("Measure").element()).toBeDisabled();
  await main.click();
  await expect.poll(app.model, SLOW).toBe("synced");
  await now.click();
  await expect.poll(app.model, SLOW).toBe("batch");
  await act(() =>
    app.cad.set({
      rebuild: { rebuilding: 3, result: null, estimate: { ...estimate, baseModelId: "previous" } },
    }),
  );
  await expect.poll(app.model, SLOW).toBe("synced");
});

// A visible estimate may be of the last edit. Never name its missing feature
// for the next edit, nor let the previous real file speak for the estimate.
it("reports only the current estimate's missing feature until the next edit", async () => {
  const mixed = { ...sizeDraft(3, "48 mm"), operations: CHANGES };
  await using app = await openPanel(
    {
      draft: sizeDraft(2, "36 mm"),
      shapeModelId: "synced",
      rebuild: { rebuilding: 2, result: null },
    },
    { on: threadWithHistory("estimate-gap", 1) },
  );
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  const estimate = {
    source,
    draftRevision: 3,
    baseModelId: "synced",
    modelId: "mixed-gap",
    ...app.temporaryFile,
    coverage: {
      source,
      features: [{ ...feature, drawn: false }],
      sizes: [{ ...mixed.variableChanges[0]!, drawn: true }],
    },
  };
  const gap = page.getByText("“Hole 4” isn’t drawn yet.");
  {
    using _timers = fakeTimers();
    await act(() =>
      app.cad.set({ draft: mixed, rebuild: { rebuilding: 3, result: null, estimate } }),
    );
    await act(() => vi.advanceTimersByTime(500));
    expect.soft(gap.elements()).toHaveLength(0);
    await expect.poll(app.model, SLOW).toBe("batch");
    expect.soft(app.panel.element().textContent).not.toContain("once Onshape has built");
    await act(() => vi.advanceTimersByTime(500));
    await expect.element(gap, { timeout: 3000 }).toBeVisible();
  }
  await act(() =>
    app.cad.set({ draft: { ...mixed, revision: 4 }, rebuild: { rebuilding: 4, result: null } }),
  );
  expect(app.model()).toBe("batch");
  expect(gap.elements()).toHaveLength(0);
  await act(() =>
    app.cad.set({ rebuild: { rebuilding: null, result: rebuiltHere(4, null, { coverage }) } }),
  );
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(gap, SLOW).not.toBeInTheDocument();
});

it("ignores an earlier comparison while the local file replaces Main", async () => {
  const waiting = { rebuilding: 3, result: null };
  await using app = await openPanel(
    { draft, rebuild: waiting },
    { on: threadWithHistory("mismatch-paints", 1) },
  );
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  const file = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => file.resolve() };
  app.waiting.of = ["local"];
  app.waiting.for = file.promise;
  await act(() => app.cad.set({ rebuild: { ...rebuild, preview, verdict: differs } }));
  await expect.poll(() => app.asked.at(-1)?._tag).toBe("local");
  expect(app.model()).toBe("synced");
  expect.soft(show.elements()).toHaveLength(0);
  file.resolve();
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(show).toBeEnabled();
  await main.click();
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(show, SLOW).not.toBeInTheDocument();
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(show).toBeEnabled();
});

// Without an authored name, try the draft's name and finally the stable id.
// A legacy partial file can report the same omission without coverage.
it.each(["download", "save"])(
  "keeps the omitted edit named through a background check and its %s",
  async (end) => {
    const partial = withoutPreview(3, {
      partly: {
        modelId: "incomplete",
        features: [],
        made: [{ partId: "plate", name: "Plate" }],
        doubtful: [],
        leftOut: rebuiltHere(3, "bolts").leftOut,
      },
    });
    const building = { _tag: "building", draftRevision: 3 } as const;
    const state = { result: partial, rebuilding: null, preview: building };
    await using app = await openPanel(
      {
        draft: { ...draft, workingFeatures: applyOperations(draft.baseFeatures, draft.operations) },
        rebuild: state,
      },
      { on: threadWithHistory("omission-check-" + end, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    const warning = (name: string) =>
      page.getByText("“" + name + "” can’t be drawn here yet.", { exact: false });
    await expect.element(warning("Hole 4"), SLOW).toBeVisible();
    if (end === "save") {
      using _clock = fakeTimers();
      await act(() =>
        app.cad.set({
          draft: { ...draft, revision: 4, variableChanges: sizeDraft(4, "48 mm").variableChanges },
          rebuild: { result: partial, rebuilding: 4 },
        }),
      );
      expect(warning("Hole 4").elements()).toHaveLength(1);
      return;
    }
    for (const id of ["hole-4", "deleted-id"]) {
      const gap = {
        source,
        features: [{ featureId: OnshapeFeatureId.make(id), name: "", drawn: false }],
        sizes: [],
      };
      await act(() =>
        app.cad.set({ rebuild: { ...state, result: { ...partial, coverage: gap } } }),
      );
      await expect.element(warning(id === "hole-4" ? "Hole 4" : id)).toBeVisible();
    }
    const file = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => file.resolve() };
    app.waiting.of = ["batch"];
    app.waiting.for = file.promise;
    await act(() => app.cad.set({ rebuild: { ...state, preview } }));
    await expect.poll(() => app.asked.at(-1)?._tag).toBe("batch");
    await expect.element(warning("Hole 4")).toBeVisible();
    file.resolve();
    await expect.poll(app.model, SLOW).toBe("batch");
    await expect.element(warning("Hole 4")).not.toBeInTheDocument();
  },
);

it("retries the chosen Onshape drawing after a comparison download fails", async () => {
  await using app = await openPanel(
    { draft, rebuild: { ...rebuild, preview, verdict: differs } },
    { on: threadWithHistory("retry-comparison", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  // Retry becomes available before the local model and its comparison return.
  await expect.element(show, SLOW).toBeEnabled();
  const fallback = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => fallback.resolve() };
  app.waiting.of = ["local"];
  app.waiting.for = fallback.promise;
  app.inaccessible.add(ready.batchId);
  await show.click();
  const retry = row.getByRole("button", { name: "Try again" });
  await expect.element(retry, SLOW).toBeEnabled();
  fallback.resolve();
  await expect.poll(app.model, SLOW).toBe("local");
  const mismatch = page.getByText("Onshape built “Plate” differently.");
  await expect.element(mismatch, SLOW).toBeVisible();
  app.inaccessible.clear();
  await retry.click();
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect.element(mismatch, SLOW).not.toBeInTheDocument();
  await expect.element(show).not.toBeInTheDocument();
});

it("keeps the partial picture and notice steady when local work ends with several edits missing", async () => {
  const gap = {
    source,
    features: [
      { ...feature, drawn: false },
      { featureId: OnshapeFeatureId.make("bore"), name: "Bearing bore", drawn: false },
    ],
    sizes: [],
  };
  const drawing = rebuiltHere(3, null, { coverage: gap });
  await using app = await openPanel(
    { draft: sizeDraft(2, "36 mm"), rebuild: { result: null, rebuilding: 2 } },
    { width: 380, on: threadWithHistory("several-omissions", 1) },
  );
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  const read = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => read.resolve() };
  app.waiting.of = ["local"];
  app.waiting.for = read.promise;
  const interim = page.getByText("“Hole 4” and 1 more aren’t drawn yet.");
  const frame = () =>
    app.panel.element().querySelector("[data-cad-frame]")!.getBoundingClientRect().toJSON();
  const before = frame();
  {
    using _timers = fakeTimers();
    await act(() => app.cad.set({ draft, rebuild: { result: drawing, rebuilding: 3 } }));
    await expect.poll(() => app.asked.at(-1)?._tag).toBe("local");

    expect.soft(app.panel.element().textContent).not.toMatch(/Hole 4.*(drawn|shown)/);
    read.resolve();
    await expect.poll(app.model, SLOW).toBe("local");
    await act(() => vi.advanceTimersByTime(1000));
    await expect.element(interim, { timeout: 3000 }).toBeVisible();
  }
  const box = () =>
    app.panel
      .element()
      .querySelector("[data-cad-status] [role=status]")!
      .getBoundingClientRect()
      .toJSON();
  const position = box();
  await interim.hover();
  await expect.element(noticeDetails, SLOW).toBeVisible();
  expect(noticeHeadings()).toEqual(["Hole 4", "Bearing bore"]);
  expect(noticeDetails.getByText("Not drawn yet").elements()).toHaveLength(2);
  await act(() => app.cad.set({ rebuild: { result: drawing, rebuilding: null } }));
  await expect
    .element(page.getByText(/“Hole 4” and 1 more can’t be drawn here yet/).first())
    .toBeVisible();
  expect(box()).toEqual(position);
  expect(frame()).toEqual(before);
  expect(app.model()).toBe("local");
});

// A quick height is neither a checked drawing nor the worker's old height.
// Don't label it before the verdict, on Main, or after the real file arrives.
it.each([true, false])(
  "labels a quick picture only when kept after a missed size (%s)",
  async (quick) => {
    const tower = sizeDraft(3, "48 mm");
    const size = tower.variableChanges[0]!;
    await using app = await openPanel(
      { draft: tower, shapeModelId: "synced", rebuild: { rebuilding: 3, result: null } },
      { width: 380, on: threadWithHistory("unconfirmed-size-" + quick, 1) },
    );
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    const frame = () =>
      app.panel.element().querySelector("[data-cad-frame]")!.getBoundingClientRect().toJSON();
    const before = frame();
    const estimate = quick
      ? {
          source,
          draftRevision: 3,
          baseModelId: "synced",
          modelId: "raised",
          ...app.temporaryFile,
          coverage: { source, sizes: [{ ...size, drawn: true }], features: [] },
        }
      : undefined;
    const message = page.getByText("Quick picture: “width” couldn’t be checked on this computer.");
    await act(() =>
      app.cad.set({ rebuild: { rebuilding: 3, result: null, ...(estimate && { estimate }) } }),
    );
    await expect.poll(app.model, SLOW).toBe(quick ? "batch" : "synced");
    expect(message.elements()).toHaveLength(0);
    const missed = withoutPreview(3, {
      coverage: { source, sizes: [{ ...size, drawn: false }], features: [] },
    });
    await act(() =>
      app.cad.set({ rebuild: { rebuilding: null, result: missed, ...(estimate && { estimate }) } }),
    );
    if (quick) {
      await expect.element(message, SLOW).toBeVisible();
      expect(app.panel.element().textContent).not.toContain("once Onshape");
      expect(button("Measure").element()).toBeDisabled();
      await main.click();
      await expect.poll(app.model, SLOW).toBe("synced");
      await expect.element(message, SLOW).not.toBeInTheDocument();
      await now.click();
      await expect.element(message, SLOW).toBeVisible();
    } else {
      await expect.element(page.getByText(/“width” can’t be drawn here yet/), SLOW).toBeVisible();
      expect(message.elements()).toHaveLength(0);
    }
    expect(frame()).toEqual(before);
    await act(() => app.cad.set({ rebuild: { rebuilding: null, result: rebuiltHere(3) } }));
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(message, SLOW).not.toBeInTheDocument();
  },
);

// A terminal estimate is an explicit server decision. Keep that picture only
// while offered, never promote it to a real model or silently ignore withdrawal.
it.each(["withdraw", "checked"])(
  "honors a retained estimate over a less complete local result until %s",
  async (end) => {
    using live = captureViewer();
    const mixed = { ...sizeDraft(3, "48 mm"), operations: CHANGES };
    await using app = await openPanel(
      { draft: mixed, shapeModelId: "synced", rebuild: { rebuilding: 3, result: null } },
      { on: threadWithHistory("retained-" + end, 1) },
    );
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    const estimate = {
      source,
      draftRevision: 3,
      baseModelId: "synced",
      modelId: "retained",
      ...app.temporaryFile,
      coverage: {
        source,
        features: [{ ...feature, drawn: false }],
        sizes: [{ ...mixed.variableChanges[0]!, drawn: true }],
      },
    };
    await act(() => app.cad.set({ rebuild: { rebuilding: 3, result: null, estimate } }));
    await expect.poll(app.model, SLOW).toBe("batch");
    const fallback = rebuiltHere(3, null, {
      coverage: { ...estimate.coverage, sizes: [{ ...mixed.variableChanges[0]!, drawn: false }] },
    });
    await act(() =>
      app.cad.set({ rebuild: { rebuilding: null, result: fallback, estimate, warnings } }),
    );
    // The notice needs the viewer's reply, which follows the frame that is on screen already.
    await expect
      .element(
        page.getByText(/Quick picture: “width” couldn’t be checked on this computer\./),
        SLOW,
      )
      .toBeVisible();
    expect(app.panel.element().textContent).not.toContain(overlap);
    expect(app.panel.element().textContent).not.toContain("once Onshape");
    await expect
      .element(page.getByText(/“Hole 4” can’t be drawn here yet/), { timeout: 4000 })
      .toBeVisible();
    expect(app.model()).toBe("batch");
    expect(button("Measure").element()).toBeDisabled();
    expect(app.asked.map((s) => s._tag)).toEqual(["synced"]);
    if (end === "withdraw") {
      await act(() => app.cad.set({ rebuild: { rebuilding: null, result: fallback } }));
      await expect.poll(app.model, SLOW).toBe("local");
    } else {
      const download = Promise.withResolvers<void>();
      using _release = { [Symbol.dispose]: () => download.resolve() };
      app.waiting.of = ["batch"];
      app.waiting.for = download.promise;
      await act(() => app.cad.set({ rebuild: { rebuilding: null, result: fallback, preview } }));
      await expect.poll(() => app.asked.at(-1)?._tag, SLOW).toBe("batch");
      expect.soft(page.getByText(/“Hole 4” can’t be drawn here yet/).elements()).toHaveLength(1);
      using paint = holdReply(await live.viewer);
      download.resolve();
      await paint.drawn;
      await act(() => {});
      expect.soft(app.panel.element().textContent).not.toContain("can’t be drawn here yet");
      paint.release();
      await expect.element(button("Measure"), SLOW).toBeEnabled();
      await expect
        .element(page.getByText(/“Hole 4” can’t be drawn here yet/))
        .not.toBeInTheDocument();
    }
  },
);

// Save can lead the worker; the old local file stays resident until the
// replacement frame, even if readModel returns eight seconds later.
it.each([true, false])(
  "names only the latest saved size while the old drawing waits eight seconds, drawn %s",
  async (drawn) => {
    const previous = sizeDraft(3, "48 mm");
    const next = {
      ...previous,
      revision: 4,
      variableChanges: [
        ...previous.variableChanges,
        { ...previous.variableChanges[0]!, name: "pinGap", expression: "6.5 in" },
      ],
    };
    await using app = await openPanel(
      { draft: previous, rebuild: { rebuilding: null, result: rebuiltHere(3) } },
      { on: threadWithHistory("slow-save-" + drawn, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    const frame = () =>
      app.panel.element().querySelector("[data-cad-frame]")!.getBoundingClientRect().toJSON();
    const before = frame();
    if (drawn) await now.click();
    const file = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => file.resolve() };
    app.waiting.of = ["local"];
    app.waiting.for = file.promise;
    const gap = page.getByText("“pinGap” isn’t drawn yet.");
    const final = page.getByText(/“pinGap” can’t be drawn here yet/);
    const position = () =>
      app.panel
        .element()
        .querySelector("[data-cad-status] [role=status]")!
        .getBoundingClientRect()
        .toJSON();
    const check = (count: number, done = false) => {
      expect.soft(gap.elements()).toHaveLength(count);
      expect.soft(final.elements()).toHaveLength(done && !drawn ? 1 : 0);
      expect
        .soft(app.panel.element().textContent)
        .not.toMatch(/Without your latest changes|and 1 more|out of date/);
      expect.soft(frame()).toEqual(before);
    };
    {
      using _clock = fakeTimers();
      await act(() => app.cad.set({ draft: next }));
      await act(() => vi.advanceTimersByTime(999));
      check(0);
      await act(() => vi.advanceTimersByTime(1));
      check(1);
      const card = position();
      await act(() => app.cad.set({ rebuild: { rebuilding: 4, result: rebuiltHere(3) } }));
      await act(() => vi.advanceTimersByTime(7000));
      check(1);
      await act(() =>
        app.cad.set({
          rebuild: {
            rebuilding: null,
            result: rebuiltHere(4, null, {
              coverage: {
                source,
                features: [],
                sizes: next.variableChanges.map((size) => ({
                  ...size,
                  drawn: drawn || size.name !== "pinGap",
                })),
              },
            }),
          },
        }),
      );
      await expect
        .poll(() => app.asked.some((s) => s._tag === "local" && s.draftRevision === 4))
        .toBe(true);
      check(1);
      file.resolve();
      await expect.element(button("Measure"), SLOW).toBeEnabled();
      await expect.element(gap, { timeout: 4000 }).not.toBeInTheDocument();
      check(0, true);
      if (!drawn) expect(position()).toEqual(card);
      await act(() => vi.advanceTimersByTime(2500));
      check(0, true);
    }
  },
);

// A size can move a plate even when its depth and pocket features are
// still missing. Keep both edits in the details and lead with a later save.
it.each([true, false])(
  "reports the unchecked plate thickness without hiding a newer edit (features drawn %s)",
  async (drawn) => {
    const sized = sizeDraft(3, "0.25 in");
    const variableChanges = ["ribHeight", "lowerTop"].map((name) => ({
      ...sized.variableChanges[0]!,
      name,
    }));
    const reason = "Plate (lower) is shown at 0.25 in. This thickness couldn’t be checked here.";
    const parts = ["Plate (lower)", "Bearing block 1", "Bearing block 2"];
    const sizes = variableChanges.map((change) => ({
      ...change,
      drawn: false,
      ...(change.name === "lowerTop"
        ? { uncertainParts: ["Plate (lower) (unchecked thickness)", ...parts.slice(1)], reason }
        : { uncertainParts: parts }),
    }));
    const features = [
      { featureId: OnshapeFeatureId.make("plate"), name: "Plate", drawn },
      { featureId: OnshapeFeatureId.make("bore"), name: "Bearing bore", drawn },
    ];
    const first = { ...sized, variableChanges, operations: CHANGES.slice(0, 2) };
    await using app = await openPanel(
      {
        draft: first,
        rebuild: {
          rebuilding: null,
          result: rebuiltHere(3, null, { coverage: { source, features, sizes } }),
        },
      },
      { on: threadWithHistory("unchecked-plate-" + drawn, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    const notice = page.getByText(reason, { exact: false });
    await expect.element(notice, { timeout: 4000 }).toBeVisible();
    expect(app.panel.element().textContent).not.toContain("can’t be drawn here yet");
    if (drawn)
      await app.panel.screenshot({ path: "__screenshots__/cad-panel/unchecked-plate.png" });
    await notice.click();
    const details = page.getByRole("dialog", { name: "Notice details" });
    await expect.element(details).toBeVisible();
    const list = details.element().textContent;
    expect(list).toContain("lowerTop");
    expect(list).toContain("ribHeight");
    expect(list?.includes("Bearing bore")).toBe(!drawn);
    await userEvent.keyboard("{Escape}");
    await act(() =>
      app.cad.set({
        draft: { ...first, revision: 4, operations: CHANGES },
        rebuild: {
          rebuilding: null,
          result: rebuiltHere(4, null, {
            coverage: { source, features: [...features, { ...feature, drawn: false }], sizes },
          }),
        },
      }),
    );
    await expect
      .element(page.getByText(drawn ? /“Hole 4” and 2 more/ : /“Hole 4” and 4 more/), SLOW)
      .toBeVisible();
    expect(notice.elements()).toHaveLength(0);
  },
);

// A comparison can finish after the local draw or before its download.
// Never label Main, an earlier revision, or a different file with its result.
const warnings = {
  draftRevision: 3,
  modelId: result.modelId!,
  overlaps: [["Motor mount", "frame tube"]],
  splits: [{ name: "Base plate", solids: 2 }],
} as const;
const overlap = "Motor mount now overlaps the frame tube.";
const split = "Base plate would split into two solids.";

it.each(["dark", "light"] as const)(
  "shows confirmed drawing warnings in one notice (%s)",
  async (theme) => {
    await using app = await openPanel(
      { draft, rebuild },
      {
        theme,
        on: threadWithHistory("confirmed-warning-" + theme, 1),
      },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    const send = button(/^Send to Onshape/);
    await expect.element(send).toBeEnabled();
    const position = () =>
      [row.element(), app.panel.element().querySelector("[data-cad-frame]")!].map((node) =>
        node.getBoundingClientRect().toJSON(),
      );
    const before = position();
    const trigger = button(overlap + " +1 more");
    for (const other of [
      { ...warnings, modelId: "different" },
      { ...warnings, draftRevision: 2 },
    ]) {
      await act(() => app.cad.set({ rebuild: { ...rebuild, warnings: other } }));
      expect(trigger.elements()).toHaveLength(0);
    }
    await act(() => app.cad.set({ rebuild: { ...rebuild, warnings } }));
    await expect.element(trigger, { timeout: 4000 }).toBeVisible();
    expect(position()).toEqual(before);
    expect(app.asked.map((item) => item._tag)).toEqual(["local"]);
    await expect.element(send).toBeEnabled();
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/confirmed-${theme}.png` });
    trigger.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(noticeDetails).toBeVisible();
    await expect.element(noticeDetails.getByText(overlap)).toBeVisible();
    await expect.element(noticeDetails.getByText(split)).toBeVisible();
    await Promise.all(
      noticeDetails
        .element()
        .getAnimations()
        .map((animation) => animation.finished),
    );
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/confirmed-open-${theme}.png` });
    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveFocus();
    await main.click();
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(trigger).not.toBeInTheDocument();
    await now.click();
    await expect.element(trigger, SLOW).toBeVisible();
    await act(() =>
      app.cad.set({
        draft: { ...draft, revision: 4, operations: CHANGES.slice(0, 2) },
        rebuild: { rebuilding: 4, result, warnings },
      }),
    );
    await expect.element(trigger).not.toBeInTheDocument();
  },
);

it("retires a single confirmed drawing warning on a source change or exact preview", async () => {
  const local = { ...rebuild, warnings: { ...warnings, splits: [] } };
  await using app = await openPanel({ draft, rebuild: local });
  const trigger = page.getByRole("button", { name: overlap, exact: true });
  await expect.element(trigger, SLOW).toBeVisible();
  const moved = { ...coverage, source: { ...source, microversionId: MOVED } };
  await act(() => app.cad.set({ rebuild: { ...local, result: { ...result, coverage: moved } } }));
  await expect.element(trigger).not.toBeInTheDocument();
  await act(() => app.cad.set({ rebuild: local }));
  await expect.element(trigger).toBeVisible();
  await act(() =>
    app.cad.set({
      rebuild: {
        ...local,
        preview,
        verdict: { _tag: "agrees", draftRevision: 3, models },
      },
    }),
  );
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect.element(trigger).not.toBeInTheDocument();
});

it("puts a split warning before grouped partial changes only when the matching drawing paints", async () => {
  const sized = sizeDraft(3, "18 in");
  const sizes = [
    {
      ...sized.variableChanges[0]!,
      drawn: false,
      uncertainParts: ["Bearing block 1", "Bearing block 2"],
    },
  ];
  const partial = rebuiltHere(3, "outline", {
    modelId: null,
    coverage: { source, sizes, features: [] },
    partly: {
      modelId: "partial",
      made: [],
      doubtful: [],
      features: [],
      leftOut: [],
      level: "probable",
    },
  });
  await using app = await openPanel(
    { draft: sized, rebuild: { rebuilding: 3, result: null } },
    { on: threadWithHistory("confirmed-split", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("synced");
  const read = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => read.resolve() };
  app.waiting.of = ["local"];
  app.waiting.for = read.promise;
  const checked = {
    rebuilding: null,
    result: partial,
    warnings: { ...warnings, modelId: "partial", overlaps: [] },
  };
  await act(() => app.cad.set({ rebuild: checked }));
  await expect.poll(() => app.asked.at(-1)?._tag, SLOW).toBe("local");
  const trigger = button(split + " +1 more");
  expect(trigger.elements()).toHaveLength(0);
  read.resolve();
  await expect.element(trigger, { timeout: 4000 }).toBeVisible();
  await trigger.click();
  await expect.element(noticeDetails.getByText(split)).toBeVisible();
  await noticeDetails.getByText("Bearing block (2)").click();
  await expect.element(noticeDetails.getByText("Bearing block 2")).toBeVisible();
  await expect.element(noticeDetails.getByText("May not show the change")).toBeVisible();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/confirmed-groups.png" });
  await userEvent.keyboard("{Escape}");
  await act(() =>
    app.cad.set({
      rebuild: {
        ...checked,
        warnings: { ...checked.warnings, splits: [{ name: "Base plate", solids: 3 }] },
      },
    }),
  );
  await expect.element(button("Base plate would split into 3 solids. +1 more")).toBeVisible();
  await act(() => app.cad.set({ rebuild: { result: partial, rebuilding: null } }));
  // On its own a doubt is only the mark.
  await expect.element(button("2 parts may not show the change")).toBeVisible();
  await expect.element(page.getByText(/Some parts may not show/)).not.toBeInTheDocument();
});

// Keep the plate warning specific to one size and show shared parts once.
it.each(["dark", "light"] as const)(
  "groups repeated parts by change and keeps the unchecked thickness on its own size (%s)",
  async (theme) => {
    const sized = sizeDraft(10, "0.25 in");
    const variableChanges = ["ribHeight", "lowerTop"].map((name) => ({
      ...sized.variableChanges[0]!,
      name,
    }));
    const numbered = (name: string, count: number) =>
      Array.from({ length: count }, (_, i) => name + " " + (i + 1));
    const common = [
      ...numbered("Bearing block", 8),
      ...numbered("Drive axle standoff", 8),
      ...["L", "R"].flatMap((side) => numbered("Guide belt " + side + " span", 4)),
      ...numbered("Guide block", 5),
      ...numbered("Rack pin", 6),
      ...numbered("Bracket", 2),
      "Mounting plate",
      "Rear tab",
      "Idler arm",
    ];
    const reason = "Lower plate is shown at 0.25 in. This thickness couldn’t be checked here.";
    const sizes = variableChanges.map((size) => ({
      ...size,
      drawn: false,
      ...(size.name === "lowerTop"
        ? { reason, uncertainParts: ["Lower plate (unchecked thickness)", ...common] }
        : { uncertainParts: [...common, "Lower plate"] }),
    }));
    await using app = await openPanel(
      {
        draft: { ...sized, variableChanges },
        rebuild: {
          rebuilding: null,
          result: rebuiltHere(10, null, { coverage: { source, sizes, features: [] } }),
        },
      },
      {
        on: threadWithHistory("notice-groups-" + theme, 1),
        theme,
        localColor: [74, 255, 192, 255],
      },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    const trigger = button(reason + " +1");
    await expect.element(trigger, SLOW).toBeVisible();
    await trigger.click();
    await expect.element(noticeDetails, SLOW).toBeVisible();
    expect(noticeHeadings()).toEqual(["ribHeight", "lowerTop", "ribHeight, lowerTop"]);
    await expect.element(noticeDetails.getByText("Thickness shown but unchecked")).toBeVisible();
    const bearings = noticeDetails.getByText("Bearing block (8)");
    await expect.element(bearings).toHaveAccessibleName("Bearing block (8)");
    await expect.element(noticeDetails.getByText("Guide belt … (8)")).toBeVisible();
    expect(noticeDetails.getByText("Idler arm").elements()).toHaveLength(1);
    const first = noticeDetails.getByText("Bearing block 1");
    await expect.element(first).not.toBeVisible();
    const panelShot = async (state: string) => {
      const popup = noticeDetails.element();
      await Promise.all(popup.getAnimations().map((animation) => animation.finished));
      const status = trigger.element().closest("[role=status]")!;
      expect(status.getBoundingClientRect().top - popup.getBoundingClientRect().bottom).toBeCloseTo(
        5,
        0,
      );
      await app.panel.screenshot({
        path: `__screenshots__/cad-panel/notice-${state}-${theme}.png`,
      });
    };
    await panelShot("collapsed");
    const brackets = noticeDetails.getByText("Bracket (2)");
    await brackets.click();
    await expect.element(noticeDetails.getByText("Bracket 1")).toBeVisible();
    const top = noticeDetails.getByRole("heading").first().element().getBoundingClientRect().top;
    expect(top).toBeGreaterThanOrEqual(noticeDetails.element().getBoundingClientRect().top);
    await panelShot("last");
    await brackets.click();
    await bearings.click();
    await expect.element(first).toBeVisible();
    await expect.element(noticeDetails.getByText("Bearing block 8")).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(first).not.toBeVisible();
    await userEvent.keyboard("{Tab}{Enter}");
    await expect.element(noticeDetails.getByText("Drive axle standoff 8")).toBeVisible();
    expect(noticeDetails.element().clientHeight).toBeLessThanOrEqual(
      app.panel.element().clientHeight / 2 + 8,
    );
    await panelShot("groups");
    await userEvent.keyboard("{Tab}");
    const belts = noticeDetails.getByText("Guide belt … (8)");
    await expect.element(belts).toHaveFocus();
    await expect
      .poll(() => belts.element().getBoundingClientRect().bottom)
      .toBeLessThanOrEqual(noticeDetails.element().getBoundingClientRect().bottom);
    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveFocus();
    await expect.element(noticeDetails).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    await expect.element(noticeDetails).toBeVisible();
    await app.panel.click({ position: { x: 100, y: 210 } });
    await expect.element(noticeDetails).not.toBeInTheDocument();
  },
);

// Uncertain origin does not prove that the size was missed. Keep known
// misses first without counting uncertain parts as definite misses.
it.each([false, true])(
  "distinguishes uncertain motor parts from confirmed misses (%s)",
  async (known) => {
    const sized = sizeDraft(3, "6.5 in");
    const motor = { ...sized.variableChanges[0]!, name: "pinGap" };
    const size = {
      ...motor,
      drawn: false,
      uncertainParts: ["Motor", "Side plate"],
      ...(known && { missingParts: ["Drive cam"] }),
    };
    await using app = await openPanel(
      {
        draft: { ...sized, variableChanges: [motor] },
        rebuild: {
          rebuilding: null,
          result: rebuiltHere(3, null, { coverage: { source, features: [], sizes: [size] } }),
        },
      },
      { on: threadWithHistory("uncertain-motor-" + known, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    const text = button(
      known ? "“Drive cam” doesn’t show “pinGap” yet." : "2 parts may not show the change",
    );
    await expect.element(text, { timeout: 3000 }).toBeVisible();
    const parts = noticeDetails.getByText("May not show the change");
    await text.click();
    // Leave the notice without opening the Now tooltip over it.
    await userEvent.unhover(text);
    await expect.element(parts, { timeout: 4000 }).toBeVisible();
    expect(noticeHeadings()).toEqual(["pinGap"]);
    expect(
      noticeDetails
        .getByRole("listitem")
        .elements()
        .map((item) => item.textContent),
    ).toEqual(known ? ["Drive cam", "Motor", "Side plate"] : ["Motor", "Side plate"]);
    await userEvent.keyboard("{Escape}");
    await expect.element(parts).not.toBeInTheDocument();
    await expect.element(text).toHaveFocus();
    await userEvent.keyboard(known ? "{Enter}" : " ");
    await expect.element(parts).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(parts).not.toBeInTheDocument();
    await text.hover();
    await expect.element(parts, { timeout: 4000 }).toBeVisible();
  },
);

it.each([1, 2])("names the %i parts still missing a partially drawn size", async (count) => {
  const { variableChanges } = sizeDraft(3, "6.5 in");
  const motor = { ...variableChanges[0]!, name: "pinGap" };
  const missingParts = ["Mounting bracket", "Drive cam"].slice(0, count);
  const gap = { source, features: [], sizes: [{ ...motor, drawn: false, missingParts }] };
  await using app = await openPanel(
    {
      draft: { ...sizeDraft(3, "6.5 in"), variableChanges: [motor] },
      rebuild: { rebuilding: null, result: rebuiltHere(3, null, { coverage: gap }) },
    },
    { on: threadWithHistory("partial-motor-" + count, 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const text = page.getByText(
    count === 1
      ? "“Mounting bracket” doesn’t show “pinGap” yet."
      : "“Mounting bracket” and 1 more don’t show “pinGap” yet.",
  );
  expect(app.panel.element().textContent).not.toMatch(/can’t be drawn here|not checked/);
  await expect.element(text, { timeout: 3000 }).toBeVisible();
  if (count > 1) {
    await text.hover();
    await expect.element(noticeDetails.getByText("Doesn’t show the change"), SLOW).toBeVisible();
    expect(
      noticeDetails
        .getByRole("listitem")
        .elements()
        .map((item) => item.textContent),
    ).toEqual(missingParts);
  }
});

// A later edit can fail before it produces any picture. Only a server-confirmed
// match to the painted model may survive, never an Undo or a different base.
it.each(["local", "estimate", "undo", "base"])(
  "keeps the raised tower on Now through an undrawable edit and replaces it directly (%s)",
  async (kind) => {
    const tower = sizeDraft(3, "48 mm");
    const raised = { source, sizes: [{ ...tower.variableChanges[0]!, drawn: true }], features: [] };
    const local = rebuiltHere(3, null, { coverage: raised });
    const quick = kind === "estimate";
    const prior = quick ? { rebuilding: 3, result: null } : { rebuilding: null, result: local };
    await using app = await openPanel(
      { draft: tower, shapeModelId: "synced", rebuild: prior },
      { on: threadWithHistory("raised-" + kind, 1) },
    );
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    const estimate = {
      ...app.temporaryFile,
      source,
      draftRevision: 3,
      baseModelId: "synced",
      modelId: "raised",
      coverage: raised,
    };
    if (quick) await act(() => app.cad.set({ rebuild: { ...prior, estimate } }));
    await expect.poll(app.model, SLOW).toBe(quick ? "batch" : "local");
    const kept = {
      draftRevision: 3,
      modelId: quick ? estimate.modelId : local.modelId!,
      coverage: { ...raised, features: [{ ...feature, drawn: false }] },
    };
    const next = { ...tower, operations: CHANGES, revision: 4 };
    const unavailable = { rebuilding: null, result: withoutPreview(4), retained: kept };
    const selected = page.getByRole("button", { name: /^Now,/ });
    const location = () =>
      [button("Measure"), selected].map((b) => b.element().getBoundingClientRect().toJSON());
    await expect.element(selected, SLOW).toHaveAttribute("aria-pressed", "true");
    const before = location();
    app.asked.length = 0;
    await act(() => app.cad.set({ draft: next }));
    await act(() => app.cad.set({ rebuild: { ...prior, rebuilding: 4 } }));
    await act(() => app.cad.set({ rebuild: unavailable }));
    const warning = page.getByText(/“Hole 4” can’t be drawn here yet/);
    await expect.element(warning, { timeout: 3000 }).toBeVisible();
    expect(app.model()).toBe(quick ? "batch" : "local");
    expect(app.asked).toEqual([]);
    expect(location()).toEqual(before);
    expect(selected.element()).toHaveAttribute("aria-pressed", "true");
    expect(app.panel.element().textContent).not.toContain("Without your latest changes");
    if (kind === "undo" || kind === "base") {
      await act(() =>
        app.cad.set(
          kind === "undo"
            ? {
                draft: { ...tower, revision: 5, variableChanges: [] },
                rebuild: { rebuilding: null, result: null },
              }
            : {
                draft: { ...sizeDraft(4, "48 mm", MOVED), operations: CHANGES },
                rebuild: unavailable,
              },
        ),
      );
      await expect.poll(app.model, SLOW).toBe("synced");
      await expect.element(warning, SLOW).not.toBeInTheDocument();
      return;
    }
    const file = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => file.resolve() };
    app.waiting.of = ["batch"];
    app.waiting.for = file.promise;
    await act(() =>
      app.cad.set({
        rebuild: {
          rebuilding: null,
          result: unavailable.result,
          preview: { ...preview, draftRevision: 4 },
        },
      }),
    );
    await expect.poll(() => app.asked.at(-1)?._tag, SLOW).toBe("batch");
    expect(warning.element()).toBeVisible();
    expect(location()).toEqual(before);
    expect(selected.element()).toHaveAttribute("aria-pressed", "true");
    file.resolve();
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    await expect.element(warning, SLOW).not.toBeInTheDocument();
    await expect.poll(app.model, SLOW).toBe("batch");
    expect(app.asked.map((s) => s._tag)).toEqual(["batch"]);
    expect(location()).toEqual(before);
    expect(selected.element()).toHaveAttribute("aria-pressed", "true");
  },
);

// Coverage follows model order, not save order. An older missing feature
// must not hide the newest failed edit, nor should Undo keep its name.
it("leads with the newest undrawn edit and drops its name on Undo", async () => {
  const floor = { featureId: OnshapeFeatureId.make("plate"), name: "Floor", drawn: false };
  const screws = { ...feature, name: "Screw holes", drawn: false };
  const previous = { ...draft, operations: CHANGES.slice(0, 2) };
  const state = (revision: number, features: (typeof floor)[]) => ({
    rebuilding: null,
    result: rebuiltHere(revision, null, { coverage: { source, features, sizes: [] } }),
  });
  await using app = await openPanel(
    { draft: previous, rebuild: state(3, [floor]) },
    { on: threadWithHistory("newest-omission", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const older = page.getByText(/“Floor” can’t be drawn here yet/);
  await expect.element(older).toBeVisible();
  await act(() =>
    app.cad.set({ draft: { ...draft, revision: 4 }, rebuild: state(4, [floor, screws]) }),
  );
  const latest = page.getByText(/“Screw holes” and 1 more can’t be drawn here yet/);
  await expect.element(latest, { timeout: 4000 }).toBeVisible();
  await latest.hover();
  await expect.element(noticeDetails, SLOW).toBeVisible();
  expect(noticeHeadings()).toEqual(["Screw holes", "Floor"]);
  await act(() => app.cad.set({ draft: { ...previous, revision: 5 }, rebuild: state(5, [floor]) }));
  await expect.element(older, SLOW).toBeVisible();
  expect(app.panel.element().textContent).not.toContain("Screw holes");
});

it("lists an older missing feature with a newly partial size", async () => {
  const floor = { ...feature, drawn: false };
  const motor = { ...sizeDraft(4, "6.5 in").variableChanges[0]!, name: "pinGap" };
  const gap = {
    source,
    features: [floor],
    sizes: [{ ...motor, drawn: false, missingParts: ["Base Plate"] }],
  };
  await using app = await openPanel(
    { draft, rebuild },
    { on: threadWithHistory("mixed-partial", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  await act(() =>
    app.cad.set({
      draft: { ...draft, revision: 4, variableChanges: [motor] },
      rebuild: { rebuilding: null, result: rebuiltHere(4, null, { coverage: gap }) },
    }),
  );
  const notice = page.getByText(/“Base Plate” doesn’t show “pinGap” yet/);
  await expect.element(notice, SLOW).toBeVisible();
  expect.soft(notice.element().textContent).toContain("+1");
  await notice.hover();
  await expect.element(noticeDetails.getByText("Base Plate"), SLOW).toBeVisible();
  expect(noticeHeadings()).toEqual(["pinGap", "Hole 4"]);
});

// A completed estimate can be the only picture that shows the raised tower.
// Saving the next change must not expose the less complete file it replaced.
it.each([false, true])(
  "keeps the completed estimate when the next save leads the rebuild (omission %s)",
  async (omitted) => {
    const tower = { ...sizeDraft(3, "48 mm"), operations: omitted ? CHANGES.slice(2) : [] };
    const features = omitted ? [{ ...feature, drawn: false }] : [];
    const size = tower.variableChanges[0]!;
    await using app = await openPanel(
      { draft: tower, shapeModelId: "synced", rebuild: { rebuilding: 3, result: null } },
      { on: threadWithHistory("terminal-next-" + omitted, 1) },
    );
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    const estimate = {
      source,
      draftRevision: 3,
      baseModelId: "synced",
      modelId: "tower",
      ...app.temporaryFile,
      coverage: { source, sizes: [{ ...size, drawn: true }], features },
    };
    await act(() => app.cad.set({ rebuild: { rebuilding: 3, result: null, estimate } }));
    await expect.poll(app.model, SLOW).toBe("batch");
    const worse = rebuiltHere(3, null, {
      coverage: { source, sizes: [{ ...size, drawn: false }], features },
    });
    await act(() => app.cad.set({ rebuild: { rebuilding: null, result: worse, estimate } }));
    const warning = page.getByText(/“Hole 4” can’t be drawn here yet/);
    if (omitted) await expect.element(warning, SLOW).toBeVisible();
    const next = { ...tower, revision: 4, operations: CHANGES };
    app.asked.length = 0;
    {
      using _clock = fakeTimers();
      await act(() => app.cad.set({ draft: next }));
      if (omitted) expect.soft(warning.elements()).toHaveLength(1);
      await expect.element(now).toHaveAttribute("aria-pressed", "true");
      expect.soft(app.asked).toEqual([]);
      await act(() => app.cad.set({ rebuild: { rebuilding: 4, result: worse } }));
      expect.soft(app.asked).toEqual([]);
      if (omitted) expect.soft(warning.elements()).toHaveLength(1);
    }
    expect(button("Measure").element()).toBeDisabled();
    await act(() => app.cad.set({ rebuild: { rebuilding: null, result: rebuiltHere(4) } }));
    await expect.poll(app.model, SLOW).toBe("local");
    expect(app.asked).toEqual([
      { _tag: "local", draftRevision: 4, modelId: rebuiltHere(4).modelId },
    ]);
  },
);

// With two consecutive undrawable saves the worker's previous result has
// no file. Neither delivery order may replace the only live picture with Main.
it.each(["worker first", "copy first", "worker finishes", "new file"])(
  "keeps the same picture across deletion, another edit and Undo until withdrawal (%s)",
  async (order) => {
    const raised = sizeDraft(6, "24 in");
    const height = { ...raised.variableChanges[0]!, drawn: true };
    const local = withoutPreview(6, {
      partly: {
        modelId: "raised",
        made: [{ partId: "tower", name: "Tower" }],
        features: [],
        doubtful: [],
        leftOut: [],
        level: "probable",
      },
      coverage: { source, features: [], sizes: [height] },
    });
    const belt = { featureId: OnshapeFeatureId.make("bolts"), name: "Bolt holes", drawn: false };
    const wall = { ...height, name: "ribHeight", expression: "8.5 in", drawn: false };
    const floor = { ...wall, name: "ribTop", expression: "#ribBase + 0.25 in" };
    const deleted = {
      ...raised,
      revision: 7,
      operations: [{ _tag: "delete-feature", featureId: belt.featureId }],
    } as const;
    const extra = order === "copy first" ? [wall, floor] : [wall];
    const taller = {
      ...deleted,
      revision: 8,
      variableChanges: [...raised.variableChanges, ...extra],
    };
    // The result lists the current draft's features. Only the retained
    // drawing still contains the deleted bolts.
    const remaining = local.features.filter((f) => f.featureId !== belt.featureId);
    const kept = (revision: number) => ({
      rebuilding: null,
      result: withoutPreview(revision, { features: remaining }),
      retained: {
        draftRevision: 6,
        modelId: "raised",
        coverage: {
          source,
          features: [belt],
          sizes: revision === 8 ? [height, ...extra] : [height],
        },
      },
    });
    await using app = await openPanel(
      { draft: raised, rebuild: { result: local, rebuilding: null } },
      { on: threadWithHistory("retained-twice-" + order.replace(" ", "-"), 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(now, SLOW).toHaveAttribute("aria-pressed", "true");
    app.asked.length = 0;
    const steady = () => {
      expect.soft(app.model()).toBe("local");
      expect.soft(app.asked).toEqual([]);
      expect.soft(now.element()).toHaveAttribute("aria-pressed", "true");
      expect.soft(app.panel.element().textContent).not.toContain("Without your latest changes");
    };
    const message = page.getByText("“Bolt holes” is deleted but still shown here.");
    {
      using _clock = fakeTimers();
      await act(() => app.cad.set({ draft: deleted, rebuild: { rebuilding: 7, result: local } }));
      await act(() => vi.advanceTimersByTime(1000));
      expect.soft(message.elements()).toHaveLength(1);
      await act(() => app.cad.set({ rebuild: kept(7) }));
      steady();
      expect.soft(message.elements()).toHaveLength(1);
      const busy = { rebuilding: 8, result: kept(7).result };
      if (order !== "copy first") await act(() => app.cad.set({ rebuild: busy }));
      else await act(() => app.cad.set({ draft: taller }));
      steady();
      expect.soft(message.elements()).toHaveLength(1);
      if (order === "new file") {
        const download = Promise.withResolvers<void>();
        using _release = { [Symbol.dispose]: () => download.resolve() };
        app.waiting.of = ["local"];
        app.waiting.for = download.promise;
        await act(() => app.cad.set({ draft: taller, rebuild: busy }));
        await act(() => app.cad.set({ rebuild: { rebuilding: null, result: rebuiltHere(8) } }));
        expect.soft(app.asked.at(-1)).toMatchObject({ _tag: "local", draftRevision: 8 });
        expect.soft(message.elements()).toHaveLength(1);
        await act(() => download.resolve());
        await expect.element(button("Measure"), SLOW).toBeEnabled();
        expect(message.elements()).toHaveLength(0);
        return;
      }
      if (order === "worker finishes") {
        await act(() => app.cad.set({ rebuild: kept(8) }));
        steady();
        expect.soft(app.panel.element().textContent).not.toContain("ribHeight");
        const rows = Promise.withResolvers<void>();
        using _release = { [Symbol.dispose]: () => rows.resolve() };
        app.cad.holdDrafts(rows.promise);
        await act(() => app.cad.set({ draft: taller }));
        expect.soft(message.elements()).toHaveLength(1);
        expect.soft(app.panel.element().textContent).not.toContain("ribHeight");
        await act(() => rows.resolve());
      } else {
        await act(() => app.cad.set({ draft: taller, rebuild: busy }));
        expect.soft(message.elements()).toHaveLength(1);
        await act(() => vi.advanceTimersByTime(1000));
        steady();
        // However long the new sizes take, the bolts are still on the screen.
        const both = `“Bolt holes” is deleted but still shown here. +${extra.length}`;
        expect.soft(page.getByText(both).elements()).toHaveLength(1);
        await act(() => app.cad.set({ rebuild: kept(8) }));
      }
      steady();
      expect
        .soft(
          page
            .getByText(`“Bolt holes” is deleted but still shown here. +${extra.length}`)
            .elements(),
        )
        .toHaveLength(1);
      await act(() =>
        app.cad.set({
          draft: { ...deleted, revision: 9 },
          rebuild: { rebuilding: 9, result: kept(8).result },
        }),
      );
      steady();
      await act(() => app.cad.set({ rebuild: kept(9) }));
      steady();
      expect.soft(message.elements()).toHaveLength(1);
    }
    await act(() => app.cad.set({ rebuild: { rebuilding: null, result: kept(9).result } }));
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(message, SLOW).not.toBeInTheDocument();
  },
);

// An earlier undrawn size belongs in the count and tooltip, never in the
// number of features the user deleted.
it.each([false, true])(
  "names the deletion separately from a missing size (previously edited %s)",
  async (edited) => {
    using live = captureViewer();
    const sized = sizeDraft(3, "24 in");
    const sizes = [{ ...sized.variableChanges[0]!, drawn: false }];
    const belt = { featureId: OnshapeFeatureId.make("bolts"), name: "Bolt holes", drawn: false };
    const bolts = sized.baseFeatures.find((f) => f.featureId === belt.featureId)!;
    const update = { _tag: "update-feature", feature: { ...bolts, name: "Bigger holes" } } as const;
    const state = (revision: number, deleted: boolean) => {
      const result = rebuiltHere(revision);
      const features = deleted ? [belt] : edited ? [{ ...belt, drawn: true }] : [];
      return {
        rebuilding: null,
        result: {
          ...result,
          features: result.features.filter((f) => !deleted || f.featureId !== belt.featureId),
          coverage: { source, features, sizes },
        },
      };
    };
    await using app = await openPanel(
      { draft: { ...sized, operations: edited ? [update] : [] }, rebuild: state(3, false) },
      { on: threadWithHistory("mixed-deletion-" + edited, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    const width = page.getByText(/“width” can’t be drawn here yet/);
    await expect.element(width, SLOW).toBeVisible();
    const notice = page.getByText("“Bolt holes” is deleted but still shown here. +1");
    {
      const rows = Promise.withResolvers<void>();
      using _release = { [Symbol.dispose]: () => rows.resolve() };
      app.cad.holdDrafts(rows.promise);
      using paint = holdReply(await live.viewer);
      using _clock = fakeTimers();
      await act(() =>
        app.cad.set({
          draft: {
            ...sized,
            revision: 4,
            operations: [{ _tag: "delete-feature", featureId: belt.featureId }],
          },
          rebuild: state(4, true),
        }),
      );
      await paint.drawn;
      await act(() => paint.release());
      expect.soft(width.elements()).toHaveLength(1);
      await act(() => rows.resolve());
      expect(button("Measure").element()).toBeEnabled();
      await act(() => vi.advanceTimersByTime(999));
      expect.soft(width.elements()).toHaveLength(1);
      expect.soft(notice.elements()).toHaveLength(0);
      await act(() => vi.advanceTimersByTime(1));
    }
    await expect.element(notice, SLOW).toBeVisible();
    await notice.hover();
    await expect.element(noticeDetails, SLOW).toBeVisible();
    expect(noticeHeadings()).toEqual(["Bolt holes", "width"]);
    await expect.element(noticeDetails.getByText("Deleted but still shown here")).toBeVisible();
  },
);

// A part that is gone from the draft and still on screen misleads more than a size that may be off.
it("names a deletion that is still shown before a later size", async () => {
  const belt = { featureId: OnshapeFeatureId.make("bolts"), name: "Bolt holes", drawn: false };
  const deleted = { _tag: "delete-feature", featureId: belt.featureId } as const;
  const state = (revision: number, sizes: ReturnType<typeof sizeDraft>["variableChanges"]) => {
    const result = rebuiltHere(revision);
    return {
      draft: { ...sizeDraft(revision, "24 in"), operations: [deleted], variableChanges: sizes },
      rebuild: {
        rebuilding: null,
        result: {
          ...result,
          features: result.features.filter((f) => f.featureId !== belt.featureId),
          coverage: {
            source,
            features: [belt],
            sizes: sizes.map((size) => ({
              ...size,
              drawn: false,
              uncertainParts: ["Floor plate"],
            })),
          },
        },
      },
    };
  };
  await using app = await openPanel(state(3, []), { on: threadWithHistory("deletion-first", 1) });
  await expect.poll(app.model, SLOW).toBe("local");
  await expect
    .element(page.getByText("“Bolt holes” is deleted but still shown here."), SLOW)
    .toBeVisible();
  await act(() => app.cad.set(state(4, sizeDraft(4, "24 in").variableChanges)));
  const notice = page.getByText("“Bolt holes” is deleted but still shown here. +1");
  await expect.element(notice, SLOW).toBeVisible();
  await notice.hover();
  await expect.element(noticeDetails, SLOW).toBeVisible();
  expect(noticeHeadings()).toEqual(["Bolt holes", "width"]);
});

it("names an applied but unchecked deletion after what is missing and before what may be off", async () => {
  const belt = {
    featureId: OnshapeFeatureId.make("bolts"),
    name: "Bolt holes",
    drawn: true,
    unchecked: true,
  } as const;
  const plate = { featureId: OnshapeFeatureId.make("plate"), name: "Plate", drawn: false };
  const deletions = [belt, plate].map(
    ({ featureId }) => ({ _tag: "delete-feature", featureId }) as const,
  );
  const state = (revision: number, withPlate: boolean) => {
    const sized = sizeDraft(revision, "24 in");
    const result = rebuiltHere(revision);
    return {
      draft: { ...sized, operations: withPlate ? deletions : deletions.slice(0, 1) },
      rebuild: {
        rebuilding: null,
        result: {
          ...result,
          features: result.features.filter((f) => f.featureId !== belt.featureId),
          coverage: {
            source,
            features: withPlate ? [belt, plate] : [belt],
            sizes: sized.variableChanges.map((size) => ({
              ...size,
              drawn: false,
              uncertainParts: ["Floor plate"],
            })),
          },
        },
      },
    };
  };
  await using app = await openPanel(state(3, false), { on: threadWithHistory("unchecked", 1) });
  await expect.poll(app.model, SLOW).toBe("local");
  const notice = page.getByText(
    "The deletion “Bolt holes” couldn’t be checked. The wrong part may be gone. +1",
  );
  await expect.element(notice, SLOW).toBeVisible();
  await notice.hover();
  await expect.element(noticeDetails, SLOW).toBeVisible();
  expect(noticeHeadings()).toEqual(["Bolt holes", "width"]);
  await expect.element(noticeDetails.getByText("Applied but unchecked")).toBeVisible();
  await act(() => app.cad.set(state(4, true)));
  await expect
    .element(page.getByText("“Plate” is deleted but still shown here. +2"), SLOW)
    .toBeVisible();
  expect(noticeHeadings()).toEqual(["Plate", "Bolt holes", "width"]);
});

// The line about newer edits and the notice about the drawing come and go on their own during a Send.
it("keeps every notice in its place while others change during a Send", async () => {
  const plate = { featureId: OnshapeFeatureId.make("plate"), name: "Plate" };
  const state = (revision: number, drawn: boolean) => ({
    draft: draftOf(CHANGES, revision),
    rebuild: {
      rebuilding: null,
      result: {
        ...rebuiltHere(revision),
        coverage: { source, features: [{ ...plate, drawn }], sizes: [] },
      },
    },
  });
  const sending = batchOf(
    { _tag: "applying", appliedOperations: 0 },
    { agreed: {}, branchWorkspaceId: null },
  );
  await using app = await openPanel(
    { ...state(3, true), batch: sending },
    { on: threadWithHistory("send-notices", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const newer = page.getByText("Your newer changes stay in the draft.");
  const queued = page.getByText("Next send queued");
  const notice = page.getByText("“Plate” can’t be drawn here yet.");
  const bottom = (one: typeof notice) => one.element().getBoundingClientRect().bottom;
  const stop = button("Stop");
  await expect.element(stop, SLOW).toBeVisible();
  const stopAt = bottom(stop);
  await act(() => app.cad.set(state(4, false)));
  await expect.element(notice, SLOW).toBeVisible();
  await expect.element(newer).toBeVisible();
  const [noticeAt, newerAt] = [bottom(notice), bottom(newer)];
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/send-notices.png" });
  await act(() => app.cad.set({ batch: { ...sending, queuedRevision: 4 } }));
  await expect.element(queued).toBeVisible();
  expect.soft(bottom(notice)).toBe(noticeAt);
  expect.soft(bottom(queued)).toBe(newerAt);
  await act(() => app.cad.set({ rebuild: state(4, true).rebuild }));
  await expect.element(notice, SLOW).not.toBeInTheDocument();
  expect.soft(bottom(queued)).toBe(newerAt);
  await act(() => app.cad.set({ ...state(5, false), batch: sending }));
  await expect.element(notice, SLOW).toBeVisible();
  expect.soft(bottom(notice)).toBe(noticeAt);
  expect.soft(bottom(newer)).toBe(newerAt);
  expect(bottom(stop)).toBe(stopAt);
});

// A fast refusal can retain a drawing with a now-deleted addition or
// an undone size. The newest removal takes precedence over old omissions.
it.each(["size", "addition", "update"])(
  "names the newest removal on a retained picture after one second (%s)",
  async (kind) => {
    const sized = sizeDraft(5, "24 in");
    const width = { ...sized.variableChanges[0]!, drawn: kind === "size" };
    const addition = kind === "addition";
    const plate = { featureId: OnshapeFeatureId.make("plate"), name: "Plate", drawn: true };
    const changed = kind === "size" ? { ...feature, drawn: false } : addition ? feature : plate;
    const before = {
      ...sized,
      revision: 4,
      operations: kind === "update" ? CHANGES.slice(0, 1) : CHANGES.slice(2),
    };
    const after = kind === "size" ? { ...before, revision: 5, variableChanges: [] } : sized;
    const local = rebuiltHere(4, null, {
      coverage: { source, features: [changed], sizes: [width] },
    });
    await using app = await openPanel(
      { draft: before, rebuild: { result: local, rebuilding: null } },
      { on: threadWithHistory("removed-" + kind, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    const removed = { drawn: false, removed: true } as const;
    const retained = {
      draftRevision: 4,
      modelId: local.modelId!,
      coverage: {
        source,
        features: [changed.drawn ? { ...changed, ...removed } : changed],
        sizes: [width.drawn ? { ...width, ...removed } : width],
      },
    };
    // The copy and the refusal can both arrive before the feature list.
    const read = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => read.resolve() };
    if (addition) app.cad.holdDrafts(read.promise);
    using _clock = fakeTimers();
    await act(() =>
      app.cad.set({
        draft: after,
        rebuild: { result: withoutPreview(5), rebuilding: null, retained },
      }),
    );
    await act(() => vi.advanceTimersByTime(999));
    expect.soft(app.panel.element().textContent).not.toContain("still shown here");
    expect
      .soft(app.panel.element().textContent)
      .toContain(
        kind === "size" ? "“Hole 4” can’t be drawn here yet" : "“width” can’t be drawn here yet",
      );
    await act(() => read.resolve());
    await act(() => vi.advanceTimersByTime(1));
    const latest = addition
      ? "“Hole 4” is deleted but still shown here. +1"
      : `“${kind === "size" ? "width" : "Plate"}” is undone but still shown here. +1`;
    expect(page.getByText(latest).elements()).toHaveLength(1);
    expect(app.model()).toBe("local");
    await act(() => app.cad.set({ rebuild: { result: rebuiltHere(5), rebuilding: null } }));
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    expect(page.getByText(latest).elements()).toHaveLength(0);
  },
);

// Undo can leave no new rows at all. Name only the reverted rows, after
// one second, and keep them through download. A cache hit must stay quiet.
it.each(["size", "size and feature", "cached", "partial", "estimate"])(
  "waits for the painted Undo before clearing the notice (%s)",
  async (kind) => {
    const restored = sizeDraft(5, "24 in");
    const band = { ...restored.variableChanges[0]!, name: "rimSize", expression: "0.125 in" };
    const prior = {
      ...restored,
      revision: 4,
      variableChanges: [...restored.variableChanges, band],
      operations: kind === "size" ? [] : CHANGES.slice(0, 1),
    };
    const coverage = {
      source,
      features: [{ featureId: OnshapeFeatureId.make("plate"), drawn: false, name: "Plate" }],
      sizes: [{ ...band, drawn: true }],
    };
    const quick = kind === "estimate";
    const result = quick ? null : rebuiltHere(4, null, kind === "partial" ? { coverage } : {});
    await using app = await openPanel(
      { draft: prior, shapeModelId: "synced", rebuild: { rebuilding: quick ? 4 : null, result } },
      { on: threadWithHistory("undo-notice-" + kind.replaceAll(" ", "-"), 1) },
    );
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    if (quick) {
      const estimate = {
        source,
        draftRevision: 4,
        modelId: "band",
        baseModelId: "synced",
        ...app.temporaryFile,
        coverage,
      };
      await act(() => app.cad.set({ rebuild: { rebuilding: 4, result, estimate } }));
      await expect.poll(app.model, SLOW).toBe("batch");
    }
    const file = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => file.resolve() };
    app.waiting.of = ["local"];
    app.waiting.for = file.promise;
    const notice = page.getByText(
      kind === "size" || kind === "partial" || quick
        ? "“rimSize” is undone but still shown here."
        : "“rimSize” and 1 more are undone but still shown here.",
    );
    using _clock = fakeTimers();
    await act(() => app.cad.set({ draft: restored, rebuild: { rebuilding: 5, result } }));
    await act(() => vi.advanceTimersByTime(999));
    expect(notice.elements()).toHaveLength(0);
    if (kind !== "cached") {
      await act(() => vi.advanceTimersByTime(1));
      if (quick) expect(app.model()).toBe("batch");
      expect.soft(notice.elements()).toHaveLength(1);
    }
    const replacement = rebuiltHere(5, null, { modelId: rebuiltHere(3).modelId });
    await act(() => app.cad.set({ rebuild: { rebuilding: null, result: replacement } }));
    await expect
      .poll(() => app.asked.some((s) => s._tag === "local" && s.draftRevision === 5))
      .toBe(true);
    expect.soft(notice.elements()).toHaveLength(kind === "cached" ? 0 : 1);
    file.resolve();
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    await act(() => vi.advanceTimersByTime(2000));
    expect(app.panel.element().textContent).not.toContain("undone but still shown");
  },
);

it("keeps a fileless omission when Undo removes a different edit", async () => {
  const bore = { featureId: OnshapeFeatureId.make("bore"), name: "Bearing bore", drawn: false };
  const previous = withoutPreview(3, { coverage: { source, features: [bore], sizes: [] } });
  await using app = await openPanel(
    { draft, rebuild: { rebuilding: null, result: previous } },
    { on: threadWithHistory("fileless-undo", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("synced");
  const warning = page.getByText(/“Bearing bore” can’t be drawn here yet/);
  await expect.element(warning, SLOW).toBeVisible();
  using _clock = fakeTimers();
  await act(() =>
    app.cad.set({
      draft: { ...draft, revision: 4, operations: CHANGES.slice(0, 2) },
      rebuild: { rebuilding: 4, result: previous },
    }),
  );
  await act(() => vi.advanceTimersByTime(1000));
  expect(warning.elements()).toHaveLength(1);
  expect(app.panel.element().textContent).not.toContain("still shown here");
});

function captureViewer() {
  const { Model } = cadPanelSlots;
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
  return {
    viewer: live.promise,
    [Symbol.dispose]: () => void Object.assign(cadPanelSlots, { Model }),
  };
}

// Let the real viewer paint, but keep the store waiting for its reply.
function holdReply(viewer: CadViewer) {
  const show = viewer.show;
  const drawn = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const spy = vi.spyOn(viewer, "show").mockImplementationOnce(async (...args) => {
    await show(...args);
    drawn.resolve();
    await reply.promise;
  });
  return {
    drawn: drawn.promise,
    release: reply.resolve,
    [Symbol.dispose]() {
      reply.resolve();
      spy.mockRestore();
    },
  };
}

// The copy arrives before the draft rows, and the viewer paints before
// acknowledging the new file. Neither gap should hide an ongoing omission.
it.each(["missing", "drawn", "first file", "still rebuilding"])(
  "keeps an omission through save and paint until %s",
  async (end) => {
    using live = captureViewer();
    const bore = { featureId: OnshapeFeatureId.make("bore"), name: "Bearing bore", drawn: false };
    const gap = { coverage: { source, features: [bore], sizes: [] } };
    const earlier = end === "first file" ? withoutPreview(3, gap) : rebuiltHere(3, null, gap);
    const features = [{ ...bore, drawn: end === "drawn" }, feature];
    const next = rebuiltHere(4, null, { coverage: { source, features, sizes: [] } });
    await using app = await openPanel(
      {
        draft: { ...draft, operations: CHANGES.slice(0, 2) },
        rebuild: { rebuilding: null, result: earlier },
      },
      { on: threadWithHistory("continuous-omission-" + end, 1) },
    );
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    const warning = page.getByText(/“Bearing bore” can’t be drawn here yet/);
    await expect.element(warning, SLOW).toBeVisible();
    const frame = () =>
      app.panel.element().querySelector("[data-cad-frame]")!.getBoundingClientRect().toJSON();
    const before = frame();
    using paint = holdReply(await live.viewer);
    const read = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => read.resolve() };
    app.cad.holdDrafts(read.promise);
    {
      using _clock = fakeTimers();
      await act(() => app.cad.set({ draft: { ...draft, revision: 4 } }));
      expect.soft(warning.elements()).toHaveLength(1);
      await act(() => app.cad.set({ rebuild: { rebuilding: 4, result: earlier } }));
      expect.soft(warning.elements()).toHaveLength(1);
      await act(() => read.resolve());
      if (end === "still rebuilding") {
        await act(() => app.cad.set({ rebuild: { rebuilding: 4, result: next } }));
        await paint.drawn;
        await act(() => vi.advanceTimersByTime(0));
        expect.soft(warning.elements()).toHaveLength(1);
        await act(() => paint.release());
        expect.soft(warning.elements()).toHaveLength(1);
        await act(() => app.cad.set({ rebuild: { rebuilding: null, result: next } }));
        expect(warning.elements()).toHaveLength(1);
        return;
      }
      await act(() => vi.advanceTimersByTime(999));
      expect.soft(warning.elements()).toHaveLength(1);
      await act(() => vi.advanceTimersByTime(1));
      // The bore is still missing on the drawing that stays meanwhile.
      const pending = page.getByText("“Hole 4” isn’t drawn yet. +1");
      await expect.element(pending).toBeVisible();
      expect(frame()).toEqual(before);
      await act(() => app.cad.set({ rebuild: { rebuilding: null, result: next } }));
      await paint.drawn;
      await act(() => vi.advanceTimersByTime(0));
      expect.soft(pending.elements()).toHaveLength(0);
      expect.soft(warning.elements()).toHaveLength(end === "drawn" ? 0 : 1);
      expect(frame()).toEqual(before);
      await act(() => paint.release());
    }
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    expect(warning.elements()).toHaveLength(end === "drawn" ? 0 : 1);
    expect(frame()).toEqual(before);
    if (end === "missing") {
      await main.click();
      await expect.poll(app.model, SLOW).toBe("synced");
      expect(warning.elements()).toHaveLength(0);
      await now.click();
      await expect.element(warning, SLOW).toBeVisible();
      await act(() =>
        app.cad.set({
          draft: { ...draft, revision: 5, operations: CHANGES.slice(0, 1) },
          rebuild: { rebuilding: 5, result: next },
        }),
      );
      await expect.element(warning).not.toBeInTheDocument();
      await act(() => app.cad.set({ rebuild: { rebuilding: null, result: rebuiltHere(5) } }));
      await expect.element(button("Measure"), SLOW).toBeEnabled();
      expect(app.panel.element().textContent).not.toMatch(
        /still shown here|can’t be drawn here yet/,
      );
    }
  },
);

// An estimate can paint before show() returns. Its paint signal must not
// announce a confirmed warning for the local file that is still downloading.
it("waits for the confirmed drawing when the estimate has painted without replying", async () => {
  using live = captureViewer();
  const mixed = { ...sizeDraft(3, "48 mm"), operations: CHANGES };
  await using app = await openPanel(
    { draft: mixed, shapeModelId: "synced", rebuild: { rebuilding: 3, result: null } },
    { on: threadWithHistory("warning-after-estimate", 1) },
  );
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  using paint = holdReply(await live.viewer);
  const estimate = {
    source,
    draftRevision: 3,
    baseModelId: "synced",
    modelId: "early",
    ...app.temporaryFile,
    coverage,
  };
  await act(() => app.cad.set({ rebuild: { rebuilding: 3, result: null, estimate } }));
  await paint.drawn;
  await expect.poll(app.model, SLOW).toBe("batch");
  const file = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => file.resolve() };
  app.waiting.of = ["local"];
  app.waiting.for = file.promise;
  await act(() => app.cad.set({ rebuild: { ...rebuild, warnings } }));
  await expect.poll(() => app.asked.at(-1)?._tag, SLOW).toBe("local");
  expect(app.model()).toBe("batch");
  expect(app.panel.element().textContent).not.toContain(overlap);
  paint.release();
  file.resolve();
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button(overlap + " +1 more"), SLOW).toBeVisible();
});

it("clears the estimate omission when the local replacement paints before its reply", async () => {
  using live = captureViewer();
  const mixed = { ...sizeDraft(3, "48 mm"), operations: CHANGES };
  await using app = await openPanel(
    { draft: mixed, shapeModelId: "synced", rebuild: { rebuilding: 3, result: null } },
    { on: threadWithHistory("estimate-repaint", 1) },
  );
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  const estimate = {
    source,
    draftRevision: 3,
    baseModelId: "synced",
    modelId: "early",
    ...app.temporaryFile,
    coverage: { source, features: [{ ...feature, drawn: false }], sizes: [] },
  };
  await act(() => app.cad.set({ rebuild: { rebuilding: 3, result: null, estimate } }));
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect.element(page.getByText("“Hole 4” isn’t drawn yet."), SLOW).toBeVisible();
  using paint = holdReply(await live.viewer);
  await act(() => app.cad.set({ rebuild }));
  await paint.drawn;
  await act(() => {});
  expect(app.panel.element().textContent).not.toMatch(/isn’t drawn yet|can’t be drawn here yet/);
});

// A worker frame can reach the canvas before show resolves. The one-second
// deadline must not bring back a notice about the picture it replaced.
it.each(["Undo", "estimate"])("keeps the notice off a painted replacement (%s)", async (kind) => {
  using live = captureViewer();
  const next = sizeDraft(5, "24 in");
  const width = next.variableChanges[0]!;
  const undo = kind === "Undo";
  const prior = undo
    ? { ...next, revision: 4, variableChanges: [width, { ...width, name: "rimSize" }] }
    : sizeDraft(4, "12 in");
  const result = rebuiltHere(4);
  await using app = await openPanel(
    { draft: prior, shapeModelId: "synced", rebuild: { rebuilding: null, result } },
    { on: threadWithHistory("paint-before-reply-" + kind, 1) },
  );
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  using paint = holdReply(await live.viewer);
  const estimate = {
    source,
    draftRevision: 5,
    baseModelId: "synced",
    modelId: "taller",
    ...app.temporaryFile,
    coverage: { source, features: [], sizes: [{ ...width, drawn: true }] },
  };
  using _clock = fakeTimers();
  await act(() =>
    app.cad.set({
      draft: next,
      rebuild: undo
        ? { rebuilding: null, result: rebuiltHere(5) }
        : { rebuilding: 5, result, estimate },
    }),
  );
  await paint.drawn;
  await act(() => vi.advanceTimersByTime(1200));
  expect(app.panel.element().textContent).not.toMatch(/still shown here|isn’t drawn yet/);
  paint.release();
});

it("counts only the insertion when the next added feature gets a new predecessor", async () => {
  const mirror = CHANGES[2]!;
  if (mirror._tag !== "add-feature") throw new Error("Expected the added hole");
  const cut = {
    ...mirror,
    feature: { ...mirror.feature, featureId: OnshapeFeatureId.make("cut"), name: "Cut" },
  };
  const previous = { ...draft, operations: [mirror] };
  const next = {
    ...draft,
    revision: 4,
    operations: [cut, { ...mirror, afterFeatureId: cut.feature.featureId }],
  };
  await using app = await openPanel(
    { draft: previous, rebuild },
    { on: threadWithHistory("insert-before-mirror", 1) },
  );
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  using _clock = fakeTimers();
  await act(() => app.cad.set({ draft: next, rebuild: { rebuilding: 4, result } }));
  await act(() => vi.advanceTimersByTime(1000));
  expect(page.getByText("“Cut” isn’t drawn yet.").elements()).toHaveLength(1);
});

// A worker signal for the next save must not turn a finished omission
// on Main back into a pending notice for the same edit.
it("keeps a fileless omission when the worker starts before the copy", async () => {
  const local = withoutPreview(3, {
    coverage: { source, features: [{ ...feature, drawn: false }], sizes: [] },
  });
  await using app = await openPanel(
    { draft, rebuild: { rebuilding: null, result: local } },
    { on: threadWithHistory("fileless-before-copy", 1) },
  );
  const warning = page.getByText(/“Hole 4” can’t be drawn here yet/);
  await expect.element(warning, SLOW).toBeVisible();
  using _clock = fakeTimers();
  await act(() => vi.advanceTimersByTime(2000));
  await act(() => app.cad.set({ rebuild: { rebuilding: 4, result: local } }));
  expect(warning.elements()).toHaveLength(1);
});

// The worker can start the next save before its copy or rows arrive.
// Inserting a cut can recreate every missing addition under a new ID.
// A quick edit after Undo must not bring back the withdrawn warning.
it.each(["replacement", "edit then replace", "replacement then resize", "Undo then resize"])(
  "tracks painted omissions when the worker starts before the copy (%s)",
  async (order) => {
    const mirror = CHANGES[2]!;
    if (mirror._tag !== "add-feature") throw new Error("Expected an addition");
    const previous = { ...sizeDraft(3, "48 mm"), operations: [mirror] };
    const local = withoutPreview(3, {
      partly: {
        modelId: "raised",
        made: [{ partId: "plate", name: "Plate" }],
        features: [],
        doubtful: [],
        leftOut: [],
      },
      coverage: {
        source,
        features: [{ ...feature, drawn: false }],
        sizes: [{ ...previous.variableChanges[0]!, drawn: true }],
      },
    });
    await using app = await openPanel(
      { draft: previous, rebuild: { rebuilding: null, result: local } },
      { on: threadWithHistory("worker-before-copy", 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    const warning = page.getByText(/“Hole 4” can’t be drawn here yet/);
    await expect.element(warning, SLOW).toBeVisible();
    const read = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => read.resolve() };
    app.cad.holdDrafts(read.promise);
    using _clock = fakeTimers();
    await act(() => vi.advanceTimersByTime(2000));
    await act(() => app.cad.set({ rebuild: { rebuilding: 4, result: local } }));
    expect.soft(warning.elements(), "worker").toHaveLength(1);
    if (order === "Undo then resize") {
      await act(() => app.cad.set({ draft: sizeDraft(4, "48 mm") }));
      await act(() => read.resolve());
      expect(warning.elements()).toHaveLength(0);
      await act(() =>
        app.cad.set({ draft: sizeDraft(5, "50 mm"), rebuild: { rebuilding: 5, result: local } }),
      );
      expect.soft(warning.elements(), "after Undo").toHaveLength(0);
      await act(() => vi.advanceTimersByTime(1000));
      expect(page.getByText("“width” isn’t drawn yet.").elements()).toHaveLength(1);
      return;
    }
    const cut = {
      ...mirror,
      feature: { ...mirror.feature, featureId: OnshapeFeatureId.make("cut"), name: "Cut" },
    };
    const edited = { ...mirror, feature: { ...mirror.feature, suppressed: true } };
    const replacingEdit = order === "edit then replace";
    const replacement = {
      ...mirror,
      afterFeatureId: cut.feature.featureId,
      feature: {
        ...(replacingEdit ? edited : mirror).feature,
        featureId: OnshapeFeatureId.make("replacement"),
      },
    };
    const operations = [cut, replacement];
    const first = replacingEdit ? [edited] : operations;
    await act(() => app.cad.set({ draft: { ...previous, revision: 4, operations: first } }));
    expect.soft(warning.elements(), "copy").toHaveLength(1);
    await act(() => read.resolve());
    if (order !== "replacement") {
      await act(() => vi.advanceTimersByTime(500));
      const size = Promise.withResolvers<void>();
      using _releaseSize = { [Symbol.dispose]: () => size.resolve() };
      app.cad.holdDrafts(size.promise);
      await act(() =>
        app.cad.set({
          draft: { ...sizeDraft(5, replacingEdit ? "48 mm" : "50 mm"), operations },
          rebuild: { rebuilding: 5, result: local },
        }),
      );
      expect.soft(warning.elements(), "next copy").toHaveLength(1);
      await act(() => size.resolve());
    }
    await act(() => vi.advanceTimersByTime(999));
    expect.soft(warning.elements(), "draft").toHaveLength(1);
    await act(() => vi.advanceTimersByTime(1));
    const message =
      order === "replacement then resize"
        ? // The picture is from before both saves.
          "“Cut” and 2 more aren’t drawn yet."
        : "“Cut” and 1 more aren’t drawn yet.";
    expect(page.getByText(message).elements()).toHaveLength(1);
  },
);
