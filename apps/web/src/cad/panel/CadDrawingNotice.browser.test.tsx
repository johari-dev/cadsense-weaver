import { OnshapeFeatureId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { batchOf, CHANGES, draftOf, problem, rebuiltHere } from "../../../test/fakeCad";
import { threadWithHistory } from "../../../test/fakeEnvironment";
import { act } from "../../../test/render";
import { SLOW, button, openPanel, sizeDraft } from "../../../test/cadShapeTest";

// The notice has room for one sentence. It must be true of what it names, the worst comes first, and
// nothing that a drawing could not vouch for may go unmentioned.

const { source } = draftOf([], 1).manifest!;
const details = page.getByRole("dialog", { name: "Notice details" });
const headings = () =>
  details
    .getByRole("heading")
    .elements()
    .map((one) => one.textContent);
const belt = {
  featureId: OnshapeFeatureId.make("bolts"),
  name: "Bolt holes",
  drawn: true,
  unchecked: true,
} as const;
const plate = { featureId: OnshapeFeatureId.make("plate"), name: "Plate", drawn: false } as const;
const deleted = { _tag: "delete-feature", featureId: belt.featureId } as const;

/** A draft that deletes the bolt holes and changes the plate, and a size with it when it is given. */
const drawing = (revision: number, width?: "24 in") => {
  const sized = sizeDraft(revision, width ?? "24 in");
  const sizes = width ? sized.variableChanges : [];
  const result = rebuiltHere(revision);
  return {
    draft: { ...sized, variableChanges: sizes, operations: [CHANGES[0]!, deleted] },
    rebuild: {
      rebuilding: null,
      result: {
        ...result,
        features: result.features.filter((one) => one.featureId !== belt.featureId),
        coverage: {
          source,
          features: [plate, belt],
          sizes: sizes.map((size) => ({ ...size, drawn: false, uncertainParts: ["Floor"] })),
        },
      },
    },
  };
};

it("counts an applied deletion apart from what can't be drawn", async () => {
  await using app = await openPanel(drawing(3), { on: threadWithHistory("notice-mixed", 1) });
  await expect.poll(app.model, SLOW).toBe("local");
  const notice = page.getByText("“Plate” can’t be drawn here yet. +1");
  await expect.element(notice, SLOW).toBeVisible();
  await notice.hover();
  await expect.element(details.getByText("Applied but unchecked"), SLOW).toBeVisible();
});

it("names what is known to be missing first, then what is unchecked, then what may be off", async () => {
  await using app = await openPanel(drawing(3), { on: threadWithHistory("notice-order", 1) });
  await expect.poll(app.model, SLOW).toBe("local");
  await act(() => app.cad.set(drawing(4, "24 in")));
  const notice = page.getByText("“Plate” can’t be drawn here yet. +2");
  await expect.element(notice, SLOW).toBeVisible();
  await notice.hover();
  await expect.element(details, SLOW).toBeVisible();
  expect(headings()).toEqual(["Plate", "Bolt holes", "width"]);
});

it("keeps an unchecked deletion within reach under a problem that Onshape reports", async () => {
  const state = drawing(3);
  const failed = {
    preview: { _tag: "failed", draftRevision: 3, problems: [problem()] },
    verdict: {
      _tag: "disagrees",
      draftRevision: 3,
      causes: [{ _tag: "failed", problem: problem() }],
    },
  } as const;
  const { result } = state.rebuild;
  const coverage = { ...result.coverage, features: [belt] };
  await using app = await openPanel(
    { ...state, rebuild: { rebuilding: null, result: { ...result, coverage }, ...failed } },
    { on: threadWithHistory("notice-onshape", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const headline = app.panel.getByText("Onshape couldn’t build “Bore lead-in”.");
  await expect.element(headline, SLOW).toBeVisible();
  await expect.element(app.panel.getByText("+1 more")).toBeVisible();
  await headline.click();
  await expect.element(details.getByText("Applied but unchecked"), SLOW).toBeVisible();
  await expect.element(details.getByText("Onshape couldn’t build “Bore lead-in”.")).toBeVisible();
  expect(headings()).toEqual(["Bolt holes"]);
});

it("shows newer changes and keeps every place in a low panel", async () => {
  await using app = await openPanel(
    { draft: draftOf(CHANGES, 3), rebuild: { rebuilding: null, result: rebuiltHere(3) } },
    { on: threadWithHistory("notice-low", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  const frame = app.panel.element().querySelector<HTMLElement>("[data-cad-frame]")!;
  const above = window.innerHeight - frame.clientHeight;
  await page.viewport(1500, above + 300);
  await expect.poll(() => frame.clientHeight).toBe(300);
  const sending = batchOf(
    { _tag: "applying", appliedOperations: 0 },
    { agreed: {}, branchWorkspaceId: null },
  );
  const state = (drawn: boolean) => ({
    draft: draftOf(CHANGES, 4),
    rebuild: {
      rebuilding: null,
      result: {
        ...rebuiltHere(4),
        coverage: { source, features: [{ ...plate, drawn }], sizes: [] },
      },
    },
  });
  await act(() => app.cad.set({ ...state(true), batch: sending }));
  const newer = page.getByText("Your newer changes stay in the draft.");
  await expect.element(newer, SLOW).toBeVisible();
  await expect.element(newer).toBeInViewport({ ratio: 1 });
  const top = () => newer.element().getBoundingClientRect().top;
  const before = top();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/notices-low-empty.png" });
  await act(() => app.cad.set(state(false)));
  await expect.element(page.getByText("“Plate” can’t be drawn here yet."), SLOW).toBeVisible();
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/notices-low-notice.png" });
  // Whole, and not cut through its middle.
  const text = page.getByText("“Plate” can’t be drawn here yet.").element().getBoundingClientRect();
  const box = app.panel.element().querySelector("[data-cad-status] [role=status]")!.parentElement!;
  expect(text.top).toBeGreaterThan(box.getBoundingClientRect().top);
  expect(text.bottom).toBeLessThan(box.getBoundingClientRect().bottom);
  expect(top()).toBe(before);
  await expect.element(newer).toBeInViewport({ ratio: 1 });
});

it("keeps an unchecked deletion within reach while exactly this draft is sent", async () => {
  const state = drawing(3);
  const { result } = state.rebuild;
  const coverage = { ...result.coverage, features: [belt] };
  await using app = await openPanel(
    { ...state, rebuild: { rebuilding: null, result: { ...result, coverage } } },
    { on: threadWithHistory("notice-sent", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const notice = page.getByText("“Bolt holes” is applied here, but couldn’t be checked.");
  await expect.element(notice, SLOW).toBeVisible();
  const { operations, revision } = state.draft;
  const fields = { plan: { source, draftRevision: revision, operations }, agreed: {} };
  for (const _tag of ["checking", "merging"] as const) {
    await act(() => app.cad.set({ batch: batchOf({ _tag }, fields) }));
    await expect
      .element(page.getByRole("region", { name: "Send to Onshape and merge" }))
      .toBeVisible();
    await expect.element(notice).toBeVisible();
  }
});
