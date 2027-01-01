import {
  type CadBatchState,
  CadBatchId,
  type CadLocalResult,
  type CadPartLook,
  CadRequestError,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { useRightPanelStore } from "~/rightPanelStore";
import {
  batchOf,
  CHANGES,
  draftOf,
  feature,
  milestoneOf,
  MOVED,
  problem,
  rebuiltHere,
} from "../../../test/fakeCad";
import { threadWithHistory } from "../../../test/fakeEnvironment";
import { act, fakeTimers } from "../../../test/render";
import { applyOperations } from "../edit/cadFeatures";
import type { CadViewer } from "../viewer/cadViewerTypes";
import { type CadModelSlotProps, cadPanelSlots } from "./slots";
import {
  SLOW,
  thread,
  ref,
  plainThread,
  stuckThread,
  openPanel,
  button,
  row,
  main,
  now,
  branch,
  label,
  expectPicture,
  expectNoPicture,
  closePreview,
  draft,
  rebuilt,
  ready,
  untrusted,
  merge,
  sizeDraft,
  withoutPreview,
} from "../../../test/cadShapeTest";

// Failures these guard against: this computer's shape passes for Onshape's, or an older one for the
// draft as it is; something is missing from a shape and nothing says so; a picture is of another
// shape than its name; a shape cannot be reached, or the panel leaves the one the user chose; an
// agent's edit takes the model away under an open tool; the row costs a server without it anything.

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
    await expect.element(label.getByRole("img", { name: "Local only", exact: true })).toBeVisible();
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
  await using app = await openPanel(
    { draft, ...rebuilt(null, 3) },
    { on: threadWithHistory("not-shown-here", 1) },
  );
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
  expect(page.getByText("Onshape could not rebuild this change.").elements()).toHaveLength(0);
});

it("keeps the part wait through a second local run of the same edit", async () => {
  const finished = { rebuilding: null, result: withoutPreview(3) };
  const preview = { _tag: "building", draftRevision: 3 } as const;
  await using app = await openPanel(
    { draft, rebuild: finished },
    { on: threadWithHistory("second-run", 1) },
  );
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
  const on = threadWithHistory("part-wait", 1);
  const result = withoutPreview(3);
  const build = { rebuilding: null, result };
  const preview = { _tag: "building", draftRevision: 3, estimateSeconds: 40 } as const;
  await using app = await openPanel({ draft, rebuild: { ...build, preview } }, { on });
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
  await act(() => useRightPanelStore.getState().close({ ...ref, threadId: on.id }));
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
  await using app = await openPanel(
    { draft, rebuild: { rebuilding: 3, result: null, preview } },
    { on: threadWithHistory("part-wait-only", 1) },
  );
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
  await using app = await openPanel(
    { draft, rebuild: build },
    { on: threadWithHistory("first-drawing", 1) },
  );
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
    await expect
      .poll(() => app.asked.some((s) => s._tag === "batch" && s.batchId === preview.batchId), SLOW)
      .toBe(true);
    await expect.element(page.getByText(/The exact shape is unavailable/)).not.toBeInTheDocument();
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
  await using app = await openPanel(
    { draft, rebuild: { ...build, preview: failure } },
    { on: threadWithHistory("partial-refusal", 1) },
  );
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
  await using app = await openPanel(
    {
      draft,
      rebuild: { ...build, preview: { _tag: "failed", draftRevision: 3, problems: [problem] } },
    },
    { on: threadWithHistory("refusal-and-fallback", 1) },
  );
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
  await using app = await openPanel(
    { draft, ...rebuilt(result) },
    { on: threadWithHistory("failed-without-preview", 1) },
  );
  const title = app.panel.getByText("This computer cannot show your changes");
  await expect.element(title, SLOW).toBeVisible();
  await expect.element(app.panel).toMatchTextContent(/The hole is larger than the plate\./);
  await expect.element(app.panel).not.toMatchTextContent(/No preview of changes/);
});

it("keeps doubts quiet during a repeat but names actual omissions", async () => {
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
  await expect.poll(app.model, SLOW).toBe("local");
  // The canvas can draw before the viewer publishes its first label.
  await expect.element(label, SLOW).toHaveTextContent("Local only");
  const quiet = () => {
    expect.soft(label.element().textContent).toBe("Local only");
    expect.soft(app.panel.element().textContent).not.toMatch(/may be out of date|Shown as before/);
    expect.soft(now.element()).toHaveAccessibleName("Now, from this computer");
    expect.soft(now.element().querySelector(".bg-warning")).toBeNull();
  };
  quiet();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/shapes-in-parts.png" });
  await act(() => app.cad.set(rebuilt(inParts(["Belt", "Gear"]), 3)));
  quiet();
  await act(() => app.cad.set(rebuilt(inParts([]))));
  quiet();
  // Neither does a part go missing without a word.
  const { partly } = inParts([]);
  await act(() =>
    app.cad.set(rebuilt({ ...inParts([]), partly: { ...partly!, missesParts: true } })),
  );
  await expect.element(app.panel.getByText("Some of your changes are not shown")).toBeVisible();
  await act(() =>
    app.cad.set({
      rebuild: {
        ...rebuilt({ ...inParts([]), partly: { ...partly!, missesParts: true } }).rebuild,
        preview: { _tag: "building", draftRevision: 3 },
      },
    }),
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
  await using app = await openPanel(
    { draft, ...unbuildable },
    { on: threadWithHistory("unbuildable-draft", 1) },
  );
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
  await using app = await openPanel(
    { draft, ...rebuilt(withoutPreview(3)) },
    { on: threadWithHistory("missing-preview", 1) },
  );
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
  await using app = await openPanel({ draft, ...rebuilt(rebuiltHere(3)) });
  await main.click();
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await button("Measure").click();
  // Mark the file missing before offering it, or opening the panel can cache it first.
  const missing = rebuiltHere(4);
  app.replaced.add(missing.modelId!);
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 4), ...rebuilt(missing) }));
  await now.click();
  await expect.element(page.getByText("There is no model to show yet."), SLOW).toBeVisible();
  expect(app.asked.some((s) => s._tag === "local" && s.modelId === missing.modelId)).toBe(true);
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 5), ...rebuilt(rebuiltHere(5)) }));
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  expect(app.asked.some((s) => s._tag === "local" && s.draftRevision === 5)).toBe(true);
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
    await expect.element(button("Measure"), SLOW).toBeEnabled();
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
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    expect(positions()).toEqual(before);
  },
);

it.each([380, 760])("keeps Sync in place at the minute change at %i px", async (width) => {
  const saved = draftOf([], 2);
  using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(saved.manifest!.syncedAt) + 59000);
  await using app = await openPanel({ draft: saved, ...rebuilt(rebuiltHere(2)) }, { width });
  const sync = button("Synced just now. Sync");
  await expect.element(sync).toBeEnabled();
  await document.fonts.ready;
  const before = sync.element().getBoundingClientRect();
  _now.mockReturnValue(Date.parse(saved.manifest!.syncedAt) + 60000);
  await act(() => app.cad.set({ draft: { ...saved, revision: 3 } }));
  const after = button("Synced 1m ago. Sync");
  await expect.element(after).toBeEnabled();
  expect(after.element().getBoundingClientRect().toJSON()).toEqual(before.toJSON());
});

it.each([380, 760])(
  "keeps the version bar still when Save milestone disappears at %i px",
  async (width) => {
    const milestones = [milestoneOf("Gears", 2)];
    await using app = await openPanel({ draft, milestones, ...rebuilt(rebuiltHere(3)) }, { width });
    const save = button("Save milestone");
    await expect.element(save).toBeEnabled();
    await document.fonts.ready;
    const controls = [main, now, button("Hide shapes")];
    const bounds = () =>
      controls.map((control) => control.element().getBoundingClientRect().toJSON());
    const before = bounds();
    await act(() => app.cad.set({ draft: draftOf([], 4), ...rebuilt(rebuiltHere(4)) }));
    await expect.element(save).not.toBeInTheDocument();
    expect.soft(bounds()).toEqual(before);
    await act(() => app.cad.set({ draft: draftOf(CHANGES, 5), ...rebuilt(rebuiltHere(5)) }));
    await expect.element(save).toBeEnabled();
    expect(bounds()).toEqual(before);
  },
);

it.each([380, 760])(
  "keeps one Send in the header from a queueable change through cleanup at %i px",
  async (width) => {
    await using app = await openPanel(
      { draft, ...rebuilt(rebuiltHere(3)) },
      { width, on: threadWithHistory(`header-send-${width}`, 1) },
    );
    const send = button("Send to Onshape and merge");
    await expect.element(send).toBeEnabled();
    await document.fonts.ready;
    const bounds = () => {
      expect(send.elements()).toHaveLength(1);
      const node = send.element();
      const rect = node.getBoundingClientRect();
      expect(
        node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
      ).toBe(true);
      return rect.toJSON();
    };
    const before = bounds();
    const sending = batchOf({ _tag: "checking" }, { agreed: {}, branchWorkspaceId: null });
    await act(() =>
      app.cad.set({
        batch: sending,
        draft: draftOf(CHANGES, 4),
        ...rebuilt(rebuiltHere(4, "bolts")),
      }),
    );
    await expect.element(button("Stop")).toBeEnabled();
    await expect.element(send).toBeEnabled();
    expect.soft(bounds()).toEqual(before);
    const receipt = batchOf(
      { _tag: "merged", ...merge },
      { agreed: {}, branchWorkspaceId: null, finishing: "updating", canQueue: true },
    );
    await act(() => app.cad.set({ batch: receipt }));
    await expect.element(button("In Onshape")).toBeEnabled();
    expect.soft(bounds()).toEqual(before);
    // During cleanup keep the painted file’s omission count without a stale warning.
    await expect.element(label, SLOW).toHaveTextContent("Local only3 features not shown");
    const read = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => read.resolve() };
    app.waiting.of = ["local"];
    app.waiting.for = read.promise;
    await act(() =>
      app.cad.set({ draft: draftOf(CHANGES, 5), ...rebuilt(rebuiltHere(5, "bolts")) }),
    );
    await expect
      .poll(() => app.asked.some((s) => s._tag === "local" && s.draftRevision === 5), SLOW)
      .toBe(true);
    await expect.element(label).toHaveTextContent("Local only3 features not shown");
    await expect.element(label.getByText("3 features not shown")).toBeVisible();
    await app.panel.screenshot({ path: `__screenshots__/cad-panel/send-warnings-${width}.png` });
    expect.soft(bounds()).toEqual(before);
    read.resolve();
    await act(() =>
      app.cad.set({
        batch: batchOf(receipt.state, { agreed: {}, branchWorkspaceId: null }),
        draft: draftOf(CHANGES, 6, MOVED),
        ...rebuilt(rebuiltHere(6)),
      }),
    );
    await expect.element(button("In Onshape")).not.toBeInTheDocument();
    await expect.element(button("More ways to send")).toBeEnabled();
    await expect.element(label, SLOW).toHaveTextContent("Local only");
    await expect.element(now).toHaveAttribute("aria-pressed", "true");
    // The header names the clean drawing when Now is folded away.
    await button("Hide shapes").click();
    await expect.element(label).not.toHaveAttribute("data-silent");
    await expect.element(label.getByRole("img", { name: "Local only" })).toBeVisible();
    expect(bounds()).toEqual(before);
    await send.click();
    const applied = () => app.cad.calls.filter((call) => call.method === "apply");
    await vi.waitFor(() =>
      expect(applied()).toMatchObject([{ input: { revision: 6, mergesWhenClean: true } }]),
    );
    expect(applied()[0]!.input).not.toHaveProperty("queueAfter");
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
  const start = Date.parse(sending.createdAt);
  using _timers = fakeTimers({ now: start + 59_000 });
  // Vitest advances timers while polling for stable layout. Only the click crosses the minute.
  using clock = vi.spyOn(Date, "now").mockReturnValue(start + 59_000);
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
  // The warning can arrive before the file and disappear during the swap.
  // Measure it on the incomplete drawing that the rejected Send leaves in place.
  await expect.element(label, SLOW).toHaveTextContent("Local only3 features not shown");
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
  expect(queued.y + queued.height).toBeLessThan(dismiss.y);
  await shot("newer");
  // Reject the next Send while the warning about the current drawing is still open.
  app.cad.refuse(new CadRequestError({ reason: "storage-failed" }));
  clock.mockReturnValue(start + 60_000);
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
  await expect.element(label, SLOW).toMatchTextContent(/^Local only$/);
  expect(bounds(stop)).toEqual(initial);
  expect(bounds(next)).toEqual(queued);
  await shot("checking");
  await act(() => app.cad.set({ batch: { ...sending, state: { _tag: "merging" } } }));
  await expect.element(stop).not.toBeInTheDocument();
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
  await expect.element(label, SLOW).toHaveTextContent("Local only3 features not shown");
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
  await expect.element(label, SLOW).toHaveTextContent("Local only3 features not shown");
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
  await expect.element(app.panel.getByText("Your newer changes stay in the draft.")).toBeVisible();
  await shot("newer");
  check();
  // A Send only covers the revision that went to Onshape. A later edit can still fail.
  await act(() =>
    app.cad.set({
      rebuild: {
        result: rebuiltHere(4),
        rebuilding: null,
        preview: { _tag: "failed", draftRevision: 4, problems: [problem()] },
        verdict: {
          _tag: "disagrees",
          draftRevision: 4,
          causes: [{ _tag: "failed", problem: problem() }],
        },
      },
    }),
  );
  await expect.poll(() => live.textContent).toContain("Onshape couldn’t build “Bore lead-in”.");
  await act(() => app.cad.set(rebuilt(rebuiltHere(4))));
  await expect.element(button("Measure"), SLOW).toBeVisible();
  for (const step of ["checking", "merging"] as const) {
    await act(() => app.cad.set({ batch: { ...sending, state: { _tag: step } } }));
    await expect.element(row).toMatchTextContent(/Sending/);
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
