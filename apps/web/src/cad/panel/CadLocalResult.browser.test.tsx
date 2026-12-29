import { OnshapeFeatureId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { CHANGES, MOVED, problem, rebuiltHere } from "../../../test/fakeCad";
import { threadWithHistory } from "../../../test/fakeEnvironment";
import { act } from "../../../test/render";
import { applyOperations } from "../edit/cadFeatures";
import {
  button,
  draft,
  main,
  now,
  openPanel,
  ready,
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
      expect(page.getByText("Onshape built “Plate” differently.").elements()).toHaveLength(1);
      if (kind === "different")
        await app.panel.screenshot({ path: "__screenshots__/cad-panel/studio-difference.png" });
      await show.click();
    }
    expect(app.model()).toBe("local");
    file.resolve();
    await expect.poll(app.model, SLOW).toBe("batch");
    expect(show.elements()).toHaveLength(0);
    await act(() =>
      app.cad.set({
        draft: { ...draft, revision: 4 },
        rebuild: { result: rebuiltHere(4), rebuilding: null, preview, verdict: differs },
      }),
    );
    await expect.poll(app.model, SLOW).toBe("local");
    expect(show.elements()).toHaveLength(0);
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
    expect
      .soft(message.elements())
      .toHaveLength(drawing.coverage?.source.microversionId === MOVED ? 0 : 1);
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
    const waiting = { rebuilding: 3, result: drawing };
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
      "“" +
        (kind === "feature" ? "Hole 4" : "width") +
        "” can’t be shown yet. It appears once Onshape has built it.",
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
    { draft: mixed, shapeModelId: "synced", rebuild: { rebuilding: 3, result: null } },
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
  await act(() => app.cad.set({ rebuild: { rebuilding: 3, result: null, estimate } }));
  await expect.poll(app.model, SLOW).toBe("batch");
  const gap = page.getByText(/“Hole 4” can’t be shown yet/);
  expect.soft(gap.elements()).toHaveLength(1);
  await act(() =>
    app.cad.set({ draft: { ...mixed, revision: 4 }, rebuild: { rebuilding: 4, result: null } }),
  );
  expect(app.model()).toBe("batch");
  expect(gap.elements()).toHaveLength(0);
  await act(() =>
    app.cad.set({ rebuild: { rebuilding: null, result: rebuiltHere(4, null, { coverage }) } }),
  );
  await expect.poll(app.model, SLOW).toBe("local");
  expect(gap.elements()).toHaveLength(0);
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
  expect.soft(show.elements()).toHaveLength(0);
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(show).toBeEnabled();
});

// Without an authored name, try the draft's name and finally the stable id.
// A legacy partial file can report the same omission without coverage.
it("keeps the omitted edit named through a background check and its download", async () => {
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
    { on: threadWithHistory("omission-check", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const warning = (name: string) =>
    page.getByText("“" + name + "” can’t be shown yet.", { exact: false });
  expect.soft(warning("Hole 4").elements()).toHaveLength(1);
  for (const id of ["hole-4", "deleted-id"]) {
    const gap = {
      source,
      features: [{ featureId: OnshapeFeatureId.make(id), name: "", drawn: false }],
      sizes: [],
    };
    await act(() => app.cad.set({ rebuild: { ...state, result: { ...partial, coverage: gap } } }));
    expect.soft(warning(id === "hole-4" ? "Hole 4" : id).elements()).toHaveLength(1);
  }
  const file = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => file.resolve() };
  app.waiting.of = ["batch"];
  app.waiting.for = file.promise;
  await act(() => app.cad.set({ rebuild: { ...state, preview } }));
  await expect.poll(() => app.asked.at(-1)?._tag).toBe("batch");
  expect.soft(warning("Hole 4").elements()).toHaveLength(1);
  file.resolve();
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect.element(warning("Hole 4")).not.toBeInTheDocument();
});

it("retries the chosen Onshape drawing after a comparison download fails", async () => {
  await using app = await openPanel(
    { draft, rebuild: { ...rebuild, preview, verdict: differs } },
    { on: threadWithHistory("retry-comparison", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  app.inaccessible.add(ready.batchId);
  await show.click();
  const retry = button("Try again");
  await expect.element(retry, SLOW).toBeEnabled();
  expect.soft(page.getByText("Onshape built “Plate” differently.").elements()).toHaveLength(1);
  app.inaccessible.clear();
  await retry.click();
  await expect.poll(app.model, SLOW).toBe("batch");
  expect(show.elements()).toHaveLength(0);
});
