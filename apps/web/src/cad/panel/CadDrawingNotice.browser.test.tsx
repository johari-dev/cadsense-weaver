import { OnshapeFeatureId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { batchOf, CHANGES, draftOf, problem, rebuiltHere } from "../../../test/fakeCad";
import { threadWithHistory } from "../../../test/fakeEnvironment";
import { act, fakeTimers } from "../../../test/render";
import { SLOW, button, main, now, openPanel, row, sizeDraft } from "../../../test/cadShapeTest";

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

it.each([
  [
    "applied but unchecked",
    belt,
    "The deletion “Bolt holes” couldn’t be checked. The wrong part may be gone.",
  ],
  [
    "still shown",
    { featureId: belt.featureId, name: belt.name, drawn: false },
    /^“Bolt holes” is deleted/,
  ],
  [
    "not drawn and unchecked",
    { ...plate, unchecked: true },
    /^The deletion “Plate” couldn’t be checked\. Its parts may still be shown\./,
  ],
] as const)(
  "keeps a deletion within reach while exactly this draft is sent (%s)",
  async (what, row, text) => {
    const state = drawing(3);
    const { result } = state.rebuild;
    const coverage = { ...result.coverage, features: [row] };
    await using app = await openPanel(
      { ...state, rebuild: { rebuilding: null, result: { ...result, coverage } } } as never,
      { on: threadWithHistory("notice-sent-" + what.split(" ").at(-1) + what.length, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    const notice = page.getByText(text);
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
  },
);

it("keeps an unchecked deletion in the open list while another size is worked out", async () => {
  const state = drawing(3, "24 in");
  const { result } = state.rebuild;
  const coverage = { ...result.coverage, features: [belt] };
  await using app = await openPanel(
    { ...state, rebuild: { rebuilding: null, result: { ...result, coverage } } },
    { on: threadWithHistory("notice-next-size", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const notice = page.getByText(
    "The deletion “Bolt holes” couldn’t be checked. The wrong part may be gone. +1",
  );
  await expect.element(notice, SLOW).toBeVisible();
  await notice.click();
  await expect.element(details, SLOW).toBeVisible();
  expect(headings()).toEqual(["Bolt holes", "width"]);
  const next = drawing(4, "24 in");
  const height = { ...next.draft.variableChanges[0]!, name: "height" };
  await act(() =>
    app.cad.set({
      draft: { ...next.draft, variableChanges: [...next.draft.variableChanges, height] },
      rebuild: { rebuilding: 4, result: { ...result, coverage } },
    }),
  );
  await expect.element(details).toBeVisible();
  expect(headings()).toContain("Bolt holes");
});

it("keeps the box for an unchecked thickness of an older save", async () => {
  const sized = sizeDraft(3, "24 in");
  const older = sized.variableChanges[0]!;
  const newer = { ...older, name: "height" };
  const reason = "Lower plate is shown at 0.25 in. This thickness couldn’t be checked here.";
  const thickness = {
    ...older,
    drawn: false,
    reason,
    uncertainParts: ["Lower plate (unchecked thickness)"],
  };
  const showing = (
    revision: number,
    variableChanges: readonly object[],
    sizes: readonly object[],
  ) =>
    ({
      draft: { ...sized, revision, variableChanges },
      rebuild: {
        rebuilding: null,
        result: rebuiltHere(revision, null, { coverage: { source, sizes, features: [] } as never }),
      },
    }) as never;
  await using app = await openPanel(showing(3, [older], [thickness]), {
    on: threadWithHistory("notice-older-thickness", 1),
  });
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(page.getByText(reason), SLOW).toBeVisible();
  const doubt = { ...newer, drawn: false, uncertainParts: ["Belt"] };
  await act(() => app.cad.set(showing(4, [older, newer], [thickness, doubt])));
  const box = page.getByText("Some parts may not show “height” yet. +1");
  await expect.element(box, SLOW).toBeVisible();
  await expect.element(button(/may not show the change$/)).not.toBeInTheDocument();
  await box.click();
  await expect.element(details.getByText("Thickness shown but unchecked"), SLOW).toBeVisible();
});

// The box over the model came with nearly every new size, and told nobody what to do. A doubt alone is
// a mark beside "Now", and nothing may move when it comes and goes. What is known to be wrong keeps the box.
it.each([
  ["dark", 760],
  ["light", 760],
  ["dark", 380],
] as const)(
  "marks a doubt beside Now without moving anything (%s, %i px)",
  async (theme, width) => {
    const sized = sizeDraft(3, "24 in");
    const height = { ...sized.variableChanges[0]!, name: "postHeight" };
    const depth = { ...height, name: "postDepth" };
    // One part more than once, one that both sizes name, and one with its thickness in doubt on one of them.
    const parts = ["Standoff", "Standoff", "Belt"];
    const doubt = [
      { ...height, drawn: false, uncertainParts: parts },
      { ...depth, drawn: false, uncertainParts: ["Belt", "Shroud"] },
    ];
    const drawn = [height, depth].map((size) => ({ ...size, drawn: true }));
    const showing = (sizes: readonly object[], features: readonly object[] = []) => ({
      draft: { ...sized, variableChanges: [height, depth] },
      rebuild: {
        rebuilding: null,
        result: rebuiltHere(3, null, { coverage: { source, sizes, features } as never }),
      },
    });
    await using app = await openPanel(showing(drawn), {
      on: threadWithHistory(`notice-mark-${theme}-${width}`, 1),
      theme,
      width,
    });
    await expect.poll(app.model, SLOW).toBe("local");
    const mark = button("4 parts may not show the change");
    const box = page.getByText(/may not show “/);
    const places = () =>
      [row, main, now, row.getByRole("group", { name: "Onshape" }), button("Hide shapes")].map(
        (one) => one.element().getBoundingClientRect().toJSON(),
      );
    const before = places();
    const shot = async (name: string) => {
      const animations = details.elements().flatMap((one) => one.getAnimations());
      await Promise.all(animations.map((one) => one.finished));
      await app.panel.screenshot({
        path: `__screenshots__/cad-panel/doubt-mark-${name}-${theme}-${width}.png`,
      });
    };

    await act(() => app.cad.set(showing(doubt)));
    await expect.element(mark, SLOW).toBeInViewport({ ratio: 1 });
    await expect.element(mark).toHaveTextContent("4");
    // Nobody who only hears the page would find the mark by chance.
    const said = page.getByRole("status").filter({ hasText: /^4 parts may not show the change$/ });
    await expect.element(said).toBeInTheDocument();
    await expect.element(box).not.toBeInTheDocument();
    expect(places()).toEqual(before);
    await shot("shown");

    // By keyboard: it follows Now, opens the same list, and gets the focus back.
    now.element().focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(mark).toHaveFocus();
    now.element().focus();
    await userEvent.keyboard("{Tab}");
    await expect.element(mark).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(details.getByText("Standoff (2)")).toBeVisible();
    expect(headings()).toEqual(["postHeight", "postDepth", "postHeight, postDepth"]);
    await shot("open");
    await userEvent.keyboard("{Escape}");
    await expect.element(details).not.toBeInTheDocument();
    await expect.element(mark).toHaveFocus();

    // With the shapes folded away it stays within reach, and moves nothing there either.
    await button("Hide shapes").click();
    await expect.element(mark).toBeInViewport({ ratio: 1 });
    const show = button("Show shapes");
    const folded = show.element().getBoundingClientRect().toJSON();
    await shot("folded");
    await mark.click();
    await expect.element(details.getByText("Standoff (2)")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await act(() => app.cad.set(showing(drawn)));
    await expect.element(mark).not.toBeInTheDocument();
    expect(show.element().getBoundingClientRect().toJSON()).toEqual(folded);
    await show.click();
    expect(places()).toEqual(before);

    // A deletion nobody could check, a miss and a thickness are for the user to read at once.
    const reason = "Lower plate is shown at 0.25 in. This thickness couldn’t be checked here.";
    const thickness = {
      ...doubt[0]!,
      reason,
      uncertainParts: ["Lower plate (unchecked thickness)"],
    };
    for (const [world, text] of [
      [
        showing(doubt, [belt]),
        /^The deletion “Bolt holes” couldn’t be checked\. The wrong part may be gone\./,
      ],
      [
        showing([{ ...doubt[0]!, missingParts: ["Rail"] }]),
        /^“Rail” doesn’t show “postHeight” yet\./,
      ],
      [showing([thickness]), reason],
    ] as const) {
      await act(() => app.cad.set(world));
      await expect.element(page.getByText(text), SLOW).toBeVisible();
      await expect.element(button(/may not show the change$/)).not.toBeInTheDocument();
    }
  },
);

it("tells two deletions with the same name apart by their order in the feature list", async () => {
  const setup = drawing(3);
  const twins = ["first", "second"].map((id) => ({
    ...setup.draft.baseFeatures[0]!,
    featureId: OnshapeFeatureId.make(id),
    name: "Delete wheel",
  }));
  const draft = {
    ...setup.draft,
    operations: twins.map(
      (feature) => ({ _tag: "add-feature", feature, afterFeatureId: null }) as const,
    ),
    workingFeatures: [...setup.draft.baseFeatures, ...twins],
  };
  const seen = twins.map(({ featureId, name }) => ({
    featureId,
    name,
    drawn: true,
    unchecked: true,
  }));
  const showing = (features: readonly object[]) => ({
    draft,
    rebuild: {
      rebuilding: null,
      result: {
        ...setup.rebuild.result,
        coverage: { source, features, sizes: [] } as never,
      },
    },
  });
  await using app = await openPanel(showing(seen), { on: threadWithHistory("notice-twins", 1) });
  await expect.poll(app.model, SLOW).toBe("local");
  const notice = page.getByText(
    "The deletion “Delete wheel (1 of 2)” couldn’t be checked. The wrong part may be gone. +1",
  );
  await expect.element(notice, SLOW).toBeVisible();
  await notice.hover();
  await expect.element(details, SLOW).toBeVisible();
  expect(headings()).toEqual(["Delete wheel (1 of 2)", "Delete wheel (2 of 2)"]);
  await app.panel.screenshot({ path: "__screenshots__/cad-panel/notice-twins.png" });
  // On its own the second one still says which it is.
  await act(() => app.cad.set(showing([seen[1]!])));
  await expect
    .element(
      page.getByText(
        "The deletion “Delete wheel (2 of 2)” couldn’t be checked. The wrong part may be gone.",
      ),
    )
    .toBeVisible();
});

it("numbers features with one name in one order, whatever became of them", async () => {
  const setup = drawing(3);
  const slot = (id: string) => ({
    ...setup.draft.baseFeatures[0]!,
    featureId: OnshapeFeatureId.make(id),
    name: "Slot",
  });
  const [first, second, third, fourth] = ["one", "two", "three", "four"].map(slot);
  const add = (feature: typeof first) =>
    ({ _tag: "add-feature", feature: feature!, afterFeatureId: null }) as const;
  const showing = (
    revision: number,
    base: readonly (typeof first)[],
    working: readonly (typeof first)[],
    operations: readonly object[],
    features: readonly object[],
  ) =>
    ({
      draft: {
        ...setup.draft,
        revision,
        baseFeatures: [...setup.draft.baseFeatures, ...base],
        workingFeatures: [...setup.draft.baseFeatures, ...working],
        operations,
      },
      rebuild: {
        rebuilding: null,
        result: rebuiltHere(revision, null, { coverage: { source, features, sizes: [] } as never }),
      },
    }) as never;
  const row = (feature: typeof first, fields: object = {}) => ({
    featureId: feature!.featureId,
    name: "Slot",
    drawn: false,
    ...fields,
  });
  const gone = { _tag: "delete-feature", featureId: first!.featureId };
  const changed = { _tag: "update-feature", feature: { ...second, suppressed: true } };
  await using app = await openPanel(
    showing(
      3,
      [first, second],
      [second, third],
      [gone, changed, add(third)],
      [row(first), row(second), row(third)],
    ),
    { on: threadWithHistory("notice-one-order", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const deletion = page.getByText(/^“Slot \(1 of 3\)” is deleted but still shown here\./);
  await expect.element(deletion, SLOW).toBeVisible();
  await deletion.click();
  await expect.element(details, SLOW).toBeVisible();
  expect(headings().toSorted()).toEqual(["Slot (1 of 3)", "Slot (2 of 3)", "Slot (3 of 3)"]);
  await userEvent.keyboard("{Escape}");

  // Once it is off the screen, the two in the list are all there is.
  const changes = [gone, changed, add(third)];
  await act(() => app.cad.set(showing(4, [first, second], [second, third], changes, [row(third)])));
  await expect.element(page.getByText(/^“Slot \(2 of 2\)” can’t be drawn/), SLOW).toBeVisible();

  // One that only the draft had is in no list any more after an undo, and still on the screen.
  const more = [...changes, add(fourth)];
  await act(() => app.cad.set(showing(5, [first, second], [second, third, fourth], more, [])));
  await expect.element(page.getByText(/^“Slot/)).not.toBeInTheDocument();
  await act(() =>
    app.cad.set(
      showing(6, [first, second], [second, third], changes, [row(fourth, { removed: true })]),
    ),
  );
  await expect
    .element(page.getByText("“Slot (3 of 3)” is deleted but still shown here."), SLOW)
    .toBeVisible();
});

// A save can take minutes. The drawing before it stays on screen for as long, and so must what is wrong with it.
it.each([
  ["applied", belt, /“Bolt holes”/],
  [
    "shown",
    { featureId: belt.featureId, name: belt.name, drawn: false },
    /^“Bolt holes” is deleted but still shown here\./,
  ],
  ["undrawn", { ...plate, unchecked: true }, /“Plate”/],
] as const)(
  "keeps a deletion in the notice through a slow save and its Send (%s)",
  async (what, row, text) => {
    const state = drawing(3, "24 in");
    const { result } = state.rebuild;
    const coverage = { ...result.coverage, features: [row] };
    await using app = await openPanel(
      { ...state, rebuild: { rebuilding: null, result: { ...result, coverage } } } as never,
      { on: threadWithHistory("notice-slow-" + what, 1) },
    );
    await expect.poll(app.model, SLOW).toBe("local");
    const status = app.panel.getByRole("status");
    await expect.element(status.getByText(text), SLOW).toBeVisible();
    const next = drawing(4, "24 in");
    const height = { ...next.draft.variableChanges[0]!, name: "height" };
    const draft = { ...next.draft, variableChanges: [...next.draft.variableChanges, height] };
    await act(() =>
      app.cad.set({ draft, rebuild: { rebuilding: 4, result: { ...result, coverage } } } as never),
    );
    const notice = status.getByRole("button").filter({ hasText: /“/ });
    const list = async () => {
      await notice.click();
      await expect.element(details, SLOW).toBeVisible();
      const found = headings();
      await userEvent.keyboard("{Escape}");
      await expect.element(details).not.toBeInTheDocument();
      return found;
    };
    // Past the second after which the new save is named as not drawn yet.
    await expect.poll(list, SLOW).toContain("height");
    expect(await list()).toEqual(expect.arrayContaining([row.name, "height", "width"]));
    if (what !== "undrawn") await expect.element(status.getByText(text)).toBeVisible();
    expect(app.model()).toBe("local");
    const { operations, revision, variableChanges } = draft;
    const plan = { source, draftRevision: revision, operations, variableChanges };
    await act(() => app.cad.set({ batch: batchOf({ _tag: "checking" }, { plan, agreed: {} }) }));
    await expect
      .element(page.getByRole("region", { name: "Send to Onshape and merge" }))
      .toBeVisible();
    expect(await list()).toContain(row.name);
    expect(app.model()).toBe("local");
  },
);

it("numbers undone renames by the names that the notice shows", async () => {
  const setup = drawing(3);
  const named = (id: string, name: string) => ({
    ...setup.draft.baseFeatures[0]!,
    featureId: OnshapeFeatureId.make(id),
    name,
  });
  const base = [named("one", "Slot"), named("two", "Second"), named("three", "Third")];
  const changed = { _tag: "update-feature", feature: { ...base[0]!, suppressed: true } };
  const renames = [named("two", "Slot"), named("three", "Slot")].map((feature) => ({
    _tag: "update-feature",
    feature,
  }));
  const result = rebuiltHere(4, null, {
    coverage: { source, features: [{ ...base[0]!, drawn: false }], sizes: [] } as never,
  });
  const draftAt = (revision: number, operations: readonly object[], working: typeof base) => ({
    ...setup.draft,
    revision,
    operations,
    baseFeatures: [...setup.draft.baseFeatures, ...base],
    workingFeatures: [...setup.draft.baseFeatures, ...working],
  });
  const renamed = [base[0]!, ...renames.map((one) => one.feature)];
  await using app = await openPanel(
    {
      draft: draftAt(4, [changed, ...renames], renamed),
      rebuild: { rebuilding: null, result },
    } as never,
    { on: threadWithHistory("notice-renames", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  await act(() =>
    app.cad.set({
      draft: draftAt(5, [changed], base),
      rebuild: { rebuilding: 5, result },
    } as never),
  );
  const notice = app.panel.getByRole("status").getByRole("button").filter({ hasText: /“Slot/ });
  await expect.element(notice, SLOW).toBeVisible();
  await notice.click();
  await expect.element(details, SLOW).toBeVisible();
  await expect.poll(() => headings().length, SLOW).toBeGreaterThan(1);
  expect(new Set(headings()).size).toBe(headings().length);
  expect(headings().every((one) => /^Slot \(\d of \d\)$/.test(one ?? ""))).toBe(true);
});

it("does not let another edit of the same deletion hide that nobody could check it", async () => {
  const state = drawing(3);
  const { result } = state.rebuild;
  const coverage = { ...result.coverage, features: [{ ...plate, unchecked: true }] };
  const rebuild = { rebuilding: null, result: { ...result, coverage } };
  await using app = await openPanel({ ...state, rebuild } as never, {
    on: threadWithHistory("notice-same-again", 1),
  });
  await expect.poll(app.model, SLOW).toBe("local");
  const status = app.panel.getByRole("status");
  await expect.element(status.getByText(/“Plate”/), SLOW).toBeVisible();
  const first = state.draft.operations[0] as { readonly feature: object };
  const again = { ...first, feature: { ...first.feature, suppressed: true } };
  const draft = { ...state.draft, revision: 4, operations: [again, deleted] };
  await act(() => app.cad.set({ draft, rebuild: { ...rebuild, rebuilding: 4 } } as never));
  // Its own row would only say that it is not drawn yet, and a Send would then hide it.
  using _clock = fakeTimers();
  await act(() => vi.advanceTimersByTime(2000));
  const plan = { source, draftRevision: 4, operations: draft.operations } as never;
  await act(() => app.cad.set({ batch: batchOf({ _tag: "checking" }, { plan, agreed: {} }) }));
  expect(status.getByText(/“Plate”/).elements()).toHaveLength(1);
});
it("keeps an undrawn deletion distinct from an applied deletion", async () => {
  const setup = drawing(3, "24 in");
  const features = [{ ...plate, unchecked: true as const }];
  const sizes = setup.draft.variableChanges.map((s) => ({ ...s, drawn: false }));
  const rebuild = {
    ...setup.rebuild,
    result: { ...setup.rebuild.result, coverage: { source, features, sizes } },
  };
  await using app = await openPanel(
    { ...setup, rebuild },
    { on: threadWithHistory("notice-undrawn", 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const notice = page.getByText(
    "The deletion “Plate” couldn’t be checked. Its parts may still be shown. +1",
  );
  await expect.element(notice, SLOW).toBeVisible();
  await notice.hover();
  await expect.element(details.getByText("Not drawn and unchecked").first(), SLOW).toBeVisible();
});

// Saves can follow each other faster than they are drawn. What is open is then all that the picture on
// screen lacks or still shows, and not just the last save.
it.each([
  { saves: ["delete", "height"], open: ["Bolt holes", "height"] },
  { saves: ["height", "delete"], open: ["Bolt holes", "height"] },
  { saves: ["delete", "height", "depth"], open: ["Bolt holes", "height", "depth"] },
  { saves: ["delete", "height", "undo height"], open: ["Bolt holes"] },
  { saves: ["height", "delete", "undo delete"], open: ["height"] },
])("names all that the picture is behind after $saves", async ({ saves, open }) => {
  // One edit is drawn already, or Main would be on screen.
  const edited = CHANGES[0]!;
  const base = { ...sizeDraft(3, "24 in"), variableChanges: [], operations: [edited] };
  const features = [{ ...plate, drawn: true }];
  const result = rebuiltHere(3, null, { coverage: { source, features, sizes: [] } });
  await using app = await openPanel(
    { draft: base, rebuild: { rebuilding: null, result } } as never,
    { on: threadWithHistory("notice-saves-" + saves.join("-").replaceAll(" ", "-"), 1) },
  );
  await expect.poll(app.model, SLOW).toBe("local");
  const status = app.panel.getByRole("status");
  const notice = status.getByRole("button").filter({ hasText: /“/ });
  const list = async () => {
    await notice.click();
    await expect.element(details, SLOW).toBeVisible();
    const found = headings();
    await userEvent.keyboard("{Escape}");
    await expect.element(details).not.toBeInTheDocument();
    return found.toSorted();
  };
  const size = (name: string) => ({ ...sizeDraft(3, "24 in").variableChanges[0]!, name });
  let now: { operations: readonly object[]; variableChanges: readonly { name: string }[] } = {
    operations: [edited],
    variableChanges: [],
  };
  let revision = 3;
  let named: readonly string[] = [];
  for (const save of saves) {
    const undone = save.startsWith("undo ") ? save.slice(5) : null;
    now =
      undone === "delete"
        ? { ...now, operations: [edited] }
        : undone
          ? { ...now, variableChanges: now.variableChanges.filter((one) => one.name !== undone) }
          : save === "delete"
            ? { ...now, operations: [edited, deleted] }
            : { ...now, variableChanges: [...now.variableChanges, size(save)] };
    revision += 1;
    await act(() =>
      app.cad.set({
        draft: { ...base, ...now, revision },
        rebuild: { rebuilding: revision, result },
      } as never),
    );
    // What was named before stays named at once, and not only after the second that a new save gets.
    const kept = named.filter((name) => name !== (undone === "delete" ? "Bolt holes" : undone));
    if (kept.length > 0) expect(await list()).toEqual(kept.toSorted());
    named = [
      ...now.operations.slice(1).map(() => "Bolt holes"),
      ...now.variableChanges.map((s) => s.name),
    ];
    await expect.poll(list, SLOW).toEqual(named.toSorted());
  }
  expect(await list()).toEqual(open.toSorted());
  expect(app.model()).toBe("local");
  const plan = { source, draftRevision: revision, ...now } as never;
  await act(() => app.cad.set({ batch: batchOf({ _tag: "checking" }, { plan, agreed: {} }) }));
  await expect
    .element(page.getByRole("region", { name: "Send to Onshape and merge" }))
    .toBeVisible();
  if (open.includes("Bolt holes")) {
    await expect
      .element(status.getByText(/^“Bolt holes” is deleted but still shown here\./))
      .toBeVisible();
    expect(await list()).toEqual(open.toSorted());
  }
  expect(app.model()).toBe("local");
});
