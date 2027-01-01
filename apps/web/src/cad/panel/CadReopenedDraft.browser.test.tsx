import { CadBatchId, OnshapeElementId, OnshapeFeatureId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { batchOf, CHANGES, draftOf, MOVED, rebuiltHere } from "../../../test/fakeCad";
import { threadWithHistory } from "../../../test/fakeEnvironment";
import { act } from "../../../test/render";
import {
  SLOW,
  button,
  draft,
  main,
  now,
  openPanel,
  rebuilt,
  stuckThread,
  withoutPreview,
} from "../../../test/cadShapeTest";

// After a restart the server has forgotten its drawing of a draft. The last view of it may stand in,
// but only for that very draft, only for as long as it is wanted, and never without saying so.

const lastView = page.getByText("Loading the model. This is your last view of it.");
const open = (name: string, world: Parameters<typeof openPanel>[0]) =>
  openPanel(world, { on: threadWithHistory(name, 1), others: [stuckThread] });
/** Leaves and comes back, when the server has forgotten its drawing and has a newer revision. */
const reopen = async (
  app: Awaited<ReturnType<typeof open>>,
  name: string,
  world: Parameters<typeof app.cad.set>[0],
) => {
  await app.goTo(stuckThread);
  await act(() => app.cad.set(world));
  await app.goTo(threadWithHistory(name, 1));
};
const drawn = { draft, ...rebuilt(rebuiltHere(3)) };
const endedView = page.getByText("This is your last view of the model.");
const forgotten = { draft: draftOf(CHANGES, 5), ...rebuilt(null, 5) };

it("never shows another part studio's drawing, although its revision lies between two of this one", async () => {
  const name = "reopened-other-studio";
  const other = draftOf(CHANGES, 4);
  const manifest = other.manifest!;
  const elementId = OnshapeElementId.make("9".repeat(24));
  await using app = await open(name, {
    draft: {
      ...other,
      manifest: { ...manifest, source: { ...manifest.source, elementId } },
    },
    ...rebuilt(rebuiltHere(4)),
  });
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await reopen(app, name, forgotten);
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
});

it("does not take Onshape's shape of a temporary branch for the draft's last drawing", async () => {
  const name = "reopened-preview";
  const preview = {
    _tag: "ready",
    draftRevision: 3,
    batchId: CadBatchId.make("preview"),
    modelId: "batch",
    featureIds: {},
  } as const;
  await using app = await open(name, {
    draft,
    rebuild: { result: rebuiltHere(3, "bolts"), rebuilding: null, preview },
  });
  await expect.poll(app.model, SLOW).toBe("batch");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await reopen(app, name, forgotten);
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
});

it.each(["the draft is discarded", "Onshape has a newer version", "the user chooses Main"])(
  "takes the last view away at once when %s",
  async (what) => {
    const name = "reopened-gone-" + what.split(" ").at(-1);
    await using app = await open(name, drawn);
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    await reopen(app, name, forgotten);
    await expect.element(lastView, SLOW).toBeVisible();
    // The next model is slow to come.
    const answer = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => answer.resolve() };
    app.waiting.for = answer.promise;
    if (what.endsWith("Main")) await main.click();
    else
      await act(() =>
        app.cad.set(
          what.endsWith("discarded")
            ? { draft: { ...draftOf([], 6), historySince: 6 }, ...rebuilt(null) }
            : {
                draft: { ...draftOf(CHANGES, 6, MOVED), historySince: 6 },
                ...rebuilt(null, 6),
              },
        ),
      );
    await expect.poll(app.model).toBeNull();
    await expect.element(lastView).not.toBeInTheDocument();
    answer.resolve();
    await expect.poll(app.model, SLOW).toBe("synced");
    await expect.element(button("Measure"), SLOW).toBeEnabled();
  },
);

it.each(["goes on", "has ended"])(
  "says that a last view is one during a send, when the rebuild %s",
  async (rebuild) => {
    const name = "reopened-sending-" + rebuild.split(" ")[0];
    await using app = await open(name, drawn);
    await expect.poll(app.model, SLOW).toBe("local");
    await expect.element(button("Measure"), SLOW).toBeEnabled();
    const batch = batchOf(
      { _tag: "applying", appliedOperations: 0 },
      {
        plan: { source: draft.manifest!.source, draftRevision: 5, operations: CHANGES },
        agreed: {},
        branchWorkspaceId: null,
      },
    );
    await reopen(app, name, {
      ...forgotten,
      batch,
      ...(rebuild === "has ended" && rebuilt(withoutPreview(5))),
    });
    await expect.element(button("Stop"), SLOW).toBeVisible();
    expect(app.model()).toBe("local");
    await expect.element(rebuild === "goes on" ? lastView : endedView).toBeVisible();
  },
);

it("waits for the draft's history rather than show Main from memory before its last view", async () => {
  const name = "reopened-late-history";
  await using app = await open(name, drawn);
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await main.click();
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await now.click();
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await app.goTo(stuckThread);
  const history = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => history.resolve() };
  app.cad.holdDrafts(history.promise);
  await act(() => app.cad.set(forgotten));
  const seen = new Set<ReturnType<typeof app.model>>();
  await app.goTo(threadWithHistory(name, 1));
  // Every frame is looked at, because one frame with Main is the failure.
  // oxlint-disable-next-line t3code/no-frame-waits-in-browser-tests
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  for (let frames = 0; frames < 30; frames += 1) {
    seen.add(app.model());
    await act(frame);
  }
  await act(() => history.resolve());
  await expect.element(lastView, SLOW).toBeVisible();
  expect(app.model()).toBe("local");
  expect(seen).not.toContain("synced");
});

it("shows Main without waiting for the draft's history when there is no last view", async () => {
  const name = "reopened-no-view";
  await using app = await open(name, { draft: draftOf([], 1) });
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await app.goTo(stuckThread);
  const history = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => history.resolve() };
  app.cad.holdDrafts(history.promise);
  await act(() => app.cad.set(forgotten));
  await app.goTo(threadWithHistory(name, 1));
  await expect.poll(app.model, SLOW).toBe("synced");
});

/** The draft as it began again after a discard, a sync or a merge. */
const begunAnew = (revision: number) => ({
  ...draftOf(CHANGES, revision, MOVED),
  historySince: revision - 1,
});

it("never saves a drawing under the name of the draft that is about to replace it", async () => {
  const name = "reopened-between-drafts";
  await using app = await open(name, drawn);
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  const answer = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => answer.resolve() };
  app.waiting.for = answer.promise;
  app.waiting.of = ["local"];
  await act(() => app.cad.set({ draft: begunAnew(8), ...rebuilt(rebuiltHere(8)) }));
  await expect.poll(() => app.asked.at(-1), SLOW).toMatchObject({ draftRevision: 8 });
  await reopen(app, name, { draft: { ...begunAnew(9), historySince: 7 }, ...rebuilt(null, 9) });
  await expect.poll(app.model, SLOW).toBe("synced");
});

it("does not go by the history of a draft that the copy is ahead of", async () => {
  const name = "reopened-old-history";
  await using app = await open(name, drawn);
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await reopen(app, name, forgotten);
  await expect.element(lastView, SLOW).toBeVisible();
  await app.goTo(stuckThread);
  const history = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => history.resolve() };
  app.cad.holdDrafts(history.promise);
  await act(() =>
    app.cad.set({ draft: { ...draftOf(CHANGES, 9), historySince: 8 }, ...rebuilt(null, 9) }),
  );
  await app.goTo(threadWithHistory(name, 1));
  await expect.element(button("Hide shapes"), SLOW).toBeVisible();
  expect(app.model()).not.toBe("local");
  await act(() => history.resolve());
  await expect.poll(app.model, SLOW).toBe("synced");
});

it("takes the last view away when another part is opened, before its history is known", async () => {
  const name = "reopened-then-other-part";
  await using app = await open(name, drawn);
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await reopen(app, name, forgotten);
  await expect.element(lastView, SLOW).toBeVisible();
  const history = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => history.resolve() };
  app.cad.holdDrafts(history.promise);
  const other = draftOf(CHANGES, 6);
  const { source } = other.manifest!;
  const elementId = OnshapeElementId.make("9".repeat(24));
  await act(() =>
    app.cad.set({
      draft: { ...other, manifest: { ...other.manifest!, source: { ...source, elementId } } },
      ...rebuilt(null, 6),
    }),
  );
  await expect.poll(app.model).not.toBe("local");
});

it("takes the last view away when a new draft of the same part begins and its history is late", async () => {
  const name = "reopened-begun-anew";
  await using app = await open(name, drawn);
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await reopen(app, name, forgotten);
  await expect.element(lastView, SLOW).toBeVisible();
  const history = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => history.resolve() };
  app.cad.holdDrafts(history.promise);
  await act(() =>
    app.cad.set({ draft: { ...draftOf(CHANGES, 9), historySince: 8 }, ...rebuilt(null, 9) }),
  );
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(lastView).not.toBeInTheDocument();
});

/** As the server says it after a sync or a discard. */
const syncedAgain = (one: ReturnType<typeof draftOf>) => ({
  ...one,
  manifest: { ...one.manifest!, syncedAt: "2026-03-17T20:00:00.000Z" },
});

it("takes the last view away at once after a discard, however late the new history is", async () => {
  const name = "reopened-discarded-late";
  await using app = await open(name, drawn);
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await reopen(app, name, forgotten);
  await expect.element(lastView, SLOW).toBeVisible();
  const history = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => history.resolve() };
  app.cad.holdDrafts(history.promise);
  await act(() =>
    app.cad.set({
      draft: syncedAgain({ ...draftOf(CHANGES, 9), historySince: 8 }),
      ...rebuilt(null, 9),
    }),
  );
  expect(app.model()).not.toBe("local");
});

it("keeps the last view through a sync that changes nothing", async () => {
  const name = "reopened-synced";
  await using app = await open(name, drawn);
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await reopen(app, name, forgotten);
  await expect.element(lastView, SLOW).toBeVisible();
  const history = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => history.resolve() };
  app.cad.holdDrafts(history.promise);
  await act(() => app.cad.set({ draft: syncedAgain(draftOf(CHANGES, 5)) }));
  expect(app.model()).toBe("local");
  await act(() => history.resolve());
  await expect.element(lastView).toBeVisible();
  expect(app.model()).toBe("local");
});

it("keeps the last view without a gap when the same draft is edited", async () => {
  const name = "reopened-edited";
  await using app = await open(name, drawn);
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await reopen(app, name, forgotten);
  await expect.element(lastView, SLOW).toBeVisible();
  const history = Promise.withResolvers<void>();
  using _release = { [Symbol.dispose]: () => history.resolve() };
  app.cad.holdDrafts(history.promise);
  await act(() => app.cad.set({ draft: draftOf(CHANGES, 6), ...rebuilt(null, 6) }));
  expect(app.model()).toBe("local");
  await act(() => history.resolve());
  await expect.element(lastView).toBeVisible();
  expect(app.model()).toBe("local");
});

it("names a last view and why nothing newer comes, and claims nothing about what it shows", async () => {
  const name = "reopened-failed";
  await using app = await open(name, drawn);
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  const featureId = OnshapeFeatureId.make("bolts");
  const { originalStop: _, ...result } = withoutPreview(5, {
    features: rebuiltHere(5, "bolts").features.map((one) =>
      one.featureId === featureId ? ({ ...one, status: "ERROR" } as const) : one,
    ),
    stop: { featureId, reason: "failed", message: "The hole is larger than the plate." },
    // Of another drawing. The picture may well show the deletion.
    coverage: {
      source: draft.manifest!.source,
      features: [{ featureId, name: "Bolt holes", drawn: false }],
      sizes: [],
    },
  });
  const deleted = { _tag: "delete-feature", featureId } as const;
  await reopen(app, name, {
    draft: draftOf([...CHANGES, deleted], 5),
    ...rebuilt(result),
  });
  await expect.element(endedView, SLOW).toBeVisible();
  expect(app.model()).toBe("local");
  await expect.element(app.panel.getByText(/The hole is larger than the plate\./)).toBeVisible();
  expect(app.panel.element().textContent).not.toMatch(/still shown here|can’t be drawn here/);
});

it("shows Main with its tools when this computer cannot rebuild drafts at all", async () => {
  const name = "reopened-no-rebuild";
  await using app = await open(name, drawn);
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await reopen(app, name, { draft: draftOf(CHANGES, 5), rebuild: null });
  await expect.poll(app.model, SLOW).toBe("synced");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
});

it("keeps no last view of a part without a Main to go to instead", async () => {
  const name = "reopened-never-synced";
  const own = { ...draft, manifest: null };
  await using app = await open(name, { draft: own, ...rebuilt(rebuiltHere(3)) });
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
  await reopen(app, name, { draft: { ...own, revision: 5 }, ...rebuilt(withoutPreview(5)) });
  await expect.element(app.panel, SLOW).toBeVisible();
  await expect.poll(app.model).toBeNull();
  await expect.element(endedView).not.toBeInTheDocument();
  // As soon as there is a drawing, it is there.
  await act(() => app.cad.set(rebuilt(rebuiltHere(5))));
  await expect.poll(app.model, SLOW).toBe("local");
  await expect.element(button("Measure"), SLOW).toBeEnabled();
});
